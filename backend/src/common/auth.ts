import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { getPool, type Queryable } from '../database/db.js';
import { Errors } from './errors.js';

/** 请求身份上下文：actor 三元组（06_SECURITY §1）。 */
export interface AuthContext {
  accountId: string;
  accountName: string;
  apiKeyId: string;
  scopes: string[];
  projectIds: string[];
  agentId: string | null;
  agentName: string | null;
  agentRole: string | null;
  runnerId: string | null;
  runnerName: string | null;
  authMethod: 'api_key' | 'session';
}

declare module 'express-serve-static-core' {
  interface Request {
    auth: AuthContext;
  }
}

export function hashApiKey(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

function readCookie(req: Request, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) return decodeURIComponent(part.slice(separator + 1).trim());
  }
  return null;
}

function isMutation(method: string): boolean {
  return !['GET', 'HEAD', 'OPTIONS'].includes(method);
}

/**
 * 鉴权中间件：API Key 只接受 Authorization: Bearer 头（禁止 URL/请求体携带）。
 * Agent 身份只来自 API Key 的 bound_agent_id。X-Agent-* 仅是客户端元数据，
 * 不参与身份选择、注册或角色判定。
 */
export async function authMiddleware(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const pool = getPool();
    const header = req.headers.authorization;
    const rawKey = header?.startsWith('Bearer ') ? header.slice('Bearer '.length).trim() : '';
    const sessionToken = rawKey ? null : readCookie(req, 'macs_session');
    let authMethod: AuthContext['authMethod'];
    let keyRow;
    if (rawKey) {
      authMethod = 'api_key';
      keyRow = (
        await pool.query(
        `SELECT k.id, k.account_id, k.scopes, k.status, k.expires_at, k.bound_agent_id, k.bound_runner_id,
                COALESCE((SELECT array_agg(aks.project_id ORDER BY aks.project_id)
                            FROM api_key_project_scopes aks WHERE aks.api_key_id = k.id), '{}') AS project_ids,
                a.display_name, a.status AS account_status,
                ai.name AS agent_name, ai.role AS agent_role, ai.status AS agent_status,
                tr.name AS runner_name, tr.status AS runner_status
         FROM api_keys k
         JOIN accounts a ON a.id = k.account_id
         LEFT JOIN agent_identities ai ON ai.id = k.bound_agent_id
         LEFT JOIN trusted_runners tr ON tr.id = k.bound_runner_id
         WHERE k.key_hash = $1`,
        [hashApiKey(rawKey)],
      )
      ).rows[0];
    } else if (sessionToken) {
      authMethod = 'session';
      keyRow = (
        await pool.query(
          `SELECT k.id, k.account_id, k.scopes, k.status, k.expires_at,
                  COALESCE((SELECT array_agg(aks.project_id ORDER BY aks.project_id)
                              FROM api_key_project_scopes aks WHERE aks.api_key_id = k.id), '{}') AS project_ids,
                  NULL::uuid AS bound_agent_id, NULL::uuid AS bound_runner_id,
                  a.display_name, a.status AS account_status,
                  NULL::text AS agent_name, NULL::text AS agent_role, NULL::text AS agent_status,
                  NULL::text AS runner_name, NULL::text AS runner_status,
                  s.id AS session_id, s.csrf_hash
             FROM human_sessions s
             JOIN api_keys k ON k.id = s.api_key_id AND k.account_id = s.account_id
             JOIN accounts a ON a.id = s.account_id
            WHERE s.token_hash = $1 AND s.status = 'active' AND s.expires_at > now()
              AND k.bound_agent_id IS NULL AND k.bound_runner_id IS NULL`,
          [hashApiKey(sessionToken)],
        )
      ).rows[0];
      if (keyRow && isMutation(req.method)) {
        const csrf = typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'] : '';
        if (!csrf || hashApiKey(csrf) !== keyRow.csrf_hash) throw Errors.forbidden('CSRF token 无效');
      }
    } else {
      throw Errors.unauthorized();
    }
    if (!keyRow || keyRow.status !== 'active' || keyRow.account_status !== 'active') throw Errors.unauthorized();
    if (keyRow.expires_at && new Date(keyRow.expires_at) < new Date()) throw Errors.unauthorized('API Key 已过期');
    if (keyRow.bound_agent_id && keyRow.agent_status !== 'active') throw Errors.unauthorized('Agent Identity 已停用');
    if (keyRow.bound_runner_id && keyRow.runner_status !== 'active') throw Errors.unauthorized('Runner 已撤销');

    const agentId: string | null = keyRow.bound_agent_id ?? null;
    const agentName: string | null = keyRow.agent_name ?? null;
    const agentRole: string | null = keyRow.agent_role ?? null;
    const runnerId: string | null = keyRow.bound_runner_id ?? null;
    const runnerName: string | null = keyRow.runner_name ?? null;

    pool
      .query('UPDATE api_keys SET last_used_at = now() WHERE id = $1', [keyRow.id])
      .catch(() => undefined);
    if (keyRow.session_id) {
      pool.query('UPDATE human_sessions SET last_seen_at = now() WHERE id = $1', [keyRow.session_id]).catch(() => undefined);
    }

    req.auth = {
      accountId: keyRow.account_id,
      accountName: keyRow.display_name,
      apiKeyId: keyRow.id,
      scopes: keyRow.scopes ?? [],
      projectIds: keyRow.project_ids ?? [],
      agentId,
      agentName,
      agentRole,
      runnerId,
      runnerName,
      authMethod,
    };
    if (runnerId && !isRunnerJobCommand(req)) {
      throw Errors.forbidden('Runner Principal 只能领取、续租或完成 Runner Job');
    }
    next();
  } catch (err) {
    next(err);
  }
}

function isRunnerJobCommand(req: Request): boolean {
  const path = req.originalUrl.split('?', 1)[0].replace(/^\/api\/v1/, '');
  if (req.method === 'GET') {
    return /^\/runner-jobs\/[0-9a-f-]+\/environment-credentials$/.test(path);
  }
  if (req.method !== 'POST') return false;
  return path === '/runner-jobs/claim'
    || /^\/runner-jobs\/[0-9a-f-]+\/(?:heartbeat|complete)$/.test(path);
}

/**
 * Key scope 检查（判定链第 1 层）：'*' 全通；'resource:write' 是 create+update 的别名；
 * 'resource:*' 覆盖该资源全部动作。
 */
export function requireScope(auth: AuthContext, resource: string, action: string): void {
  if (hasScope(auth, resource, action)) return;
  throw Errors.forbidden(`API Key 缺少权限 ${resource}:${action}`, { required: `${resource}:${action}` });
}

/** 与 requireScope 同口径的无异常判定，供派生工作池过滤不可见/不可领取项。 */
export function hasScope(auth: AuthContext, resource: string, action: string): boolean {
  const s = auth.scopes;
  if (s.includes('*') || s.includes(`${resource}:*`) || s.includes(`${resource}:${action}`)) return true;
  return (action === 'create' || action === 'update') && s.includes(`${resource}:write`);
}

const READ_SCOPE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
  [/^\/api-keys(?:\/|$)/, 'api-key'],
  [/^\/agent-identities(?:\/|$)/, 'api-key'],
  [/^\/tasks\/[^/]+\/changesets(?:\/|$)/, 'changeset'],
  [/^\/tasks\/[^/]+\/test-cases(?:\/|$)/, 'test_case'],
  [/^\/tasks\/[^/]+\/test-runs(?:\/|$)/, 'test_run'],
  [/^\/projects\/[^/]+\/trusted-runners(?:\/|$)/, 'runner'],
  [/^\/projects(?:\/|$)/, 'project'],
  [/^\/repositories(?:\/|$)/, 'repository'],
  [/^\/requirements(?:\/|$)/, 'requirement'],
  [/^\/features(?:\/|$)/, 'feature'],
  [/^\/design-docs(?:\/|$)/, 'design'],
  [/^\/(?:contracts|contract-baselines)(?:\/|$)/, 'contract'],
  [/^\/tasks(?:\/|$)/, 'task'],
  [/^\/(?:reviews|review-rounds)(?:\/|$)/, 'review'],
  [/^\/issues(?:\/|$)/, 'issue'],
  [/^\/change-requests(?:\/|$)/, 'change_request'],
  [/^\/conflicts(?:\/|$)/, 'conflict'],
  [/^\/canvas(?:\/|$)/, 'canvas'],
  [/^\/test-data-snapshots(?:\/|$)/, 'test_data'],
  [/^\/test-environments(?:\/|$)/, 'test_environment'],
  [/^\/ci-runs(?:\/|$)/, 'ci_run'],
  [/^\/decisions(?:\/|$)/, 'decision'],
  [/^\/agent\/requirements(?:\/|$)/, 'requirement'],
  [/^\/agent\/tasks(?:\/|$)/, 'task'],
  [/^\/agent\/issues(?:\/|$)/, 'issue'],
  [/^\/(?:search|graphs|timeline)(?:\/|$)/, 'project'],
];

/** GET/HEAD 也必须受 API Key 的显式 read scope 约束。 */
export function readScopeMiddleware(req: Request, _res: Response, next: NextFunction): void {
  try {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      next();
      return;
    }
    const path = req.originalUrl.split('?', 1)[0].replace(/^\/api\/v1/, '') || '/';
    const rule = READ_SCOPE_RULES.find(([pattern]) => pattern.test(path));
    if (rule) requireScope(req.auth, rule[1], 'read');
    next();
  } catch (error) {
    next(error);
  }
}

/** 自评隔离粒度（D1，projects.review_isolation）：api_key 为安全默认，account 最严。 */
export type ReviewIsolation = 'agent' | 'api_key' | 'account';

/** 提交人/处理人三元组（changeset submitted_by_* / 文档 updated_by_* / issue resolvedBy*）。 */
export interface ActorTriple {
  accountId: unknown;
  apiKeyId: unknown;
  agentId: unknown;
}

export async function getReviewIsolation(db: Queryable, projectId: string): Promise<ReviewIsolation> {
  const row = (await db.query(`SELECT review_isolation FROM projects WHERE id = $1`, [projectId])).rows[0];
  return (row?.review_isolation as ReviewIsolation) ?? 'api_key';
}

/**
 * 按隔离粒度判定"同一执行者"（不得测试/评审/批准自己提交的内容）：
 * - agent：仅同一 Agent 身份算同人；双方都未声明 Agent 时退化比较 API Key
 *   （否则同一裸 Key 提交又评审就绕过了护栏）；
 * - api_key：同 Key 或同 Agent 算同人（一个 Key 下的多个 Agent 视为一个信任单元）；
 * - account：三元组任一相同即同人（历史行为，最严）。
 */
export function isSameActor(isolation: ReviewIsolation, submitter: ActorTriple, auth: AuthContext): boolean {
  const sameAgent = submitter.agentId != null && submitter.agentId === auth.agentId;
  if (isolation === 'agent') {
    return sameAgent || (submitter.agentId == null && auth.agentId == null && submitter.apiKeyId === auth.apiKeyId);
  }
  const sameKey = submitter.apiKeyId != null && submitter.apiKeyId === auth.apiKeyId;
  if (isolation === 'api_key') return sameAgent || sameKey;
  return sameAgent || sameKey || (submitter.accountId != null && submitter.accountId === auth.accountId);
}

/** 读项目隔离粒度并校验，不通过抛 SELF_REVIEW_FORBIDDEN。 */
export async function assertNotSameActor(
  db: Queryable,
  projectId: string,
  submitter: ActorTriple,
  auth: AuthContext,
): Promise<void> {
  if (isSameActor(await getReviewIsolation(db, projectId), submitter, auth)) {
    throw Errors.selfReviewForbidden();
  }
}

const ROLE_LEVEL: Record<string, number> = { viewer: 1, tester: 2, reviewer: 2, developer: 2, maintainer: 3, owner: 4 };
const NEED_LEVEL: Record<'read' | 'write' | 'admin', number> = { read: 1, write: 2, admin: 3 };

const MEMBER_CAPABILITIES: Record<string, ReadonlySet<string>> = {
  owner: new Set(['*']),
  maintainer: new Set(['*']),
  developer: new Set([
    'task:create', 'task:update', 'task:submit', 'task:claim', 'task:complete',
    'changeset:create', 'contract:create', 'contract:update', 'contract:submit', 'issue:resolve',
  ]),
  reviewer: new Set([
    'task:approve', 'task:complete', 'review:create', 'contract:approve', 'contract:freeze', 'issue:verify',
  ]),
  tester: new Set(['test_case:create', 'test_run:create', 'test_run:update', 'issue:verify']),
  viewer: new Set(),
};

const AGENT_CAPABILITIES: Record<string, ReadonlySet<string>> = {
  analyst: new Set([
    'requirement:create', 'requirement:update', 'requirement:delete', 'requirement:submit',
    'feature:create', 'feature:update',
  ]),
  developer: new Set([
    'task:create', 'task:update', 'task:submit', 'task:claim', 'task:complete',
    'changeset:create', 'issue:resolve',
  ]),
  reviewer: MEMBER_CAPABILITIES.reviewer,
  tester: MEMBER_CAPABILITIES.tester,
  acceptor: new Set(['task:complete', 'issue:verify']),
  architect: new Set([
    'design:create', 'design:update', 'design:submit', 'design:freeze',
    'contract:create', 'contract:update', 'contract:submit', 'contract:freeze',
  ]),
  coordinator: new Set(['*']),
};

function allowsCapability(capabilities: ReadonlySet<string> | undefined, capability: string): boolean {
  return capabilities?.has('*') === true || capabilities?.has(capability) === true;
}

/** ProjectMember 项目角色检查（判定链第 2 层）。 */
export async function assertProjectRole(
  db: Queryable,
  auth: AuthContext,
  projectId: string,
  need: 'read' | 'write' | 'admin',
): Promise<void> {
  if (!auth.projectIds.includes(projectId)) {
    throw Errors.forbidden('API Key 不允许访问该项目', { projectId });
  }
  if (need === 'admin' && (auth.agentId || auth.runnerId)) {
    throw Errors.forbidden('机器 Principal 不得执行项目治理操作', { projectId });
  }
  const row = (
    await db.query('SELECT role FROM project_members WHERE project_id = $1 AND account_id = $2', [
      projectId,
      auth.accountId,
    ])
  ).rows[0];
  if (!row) throw Errors.forbidden('不是该项目成员', { projectId });
  if ((ROLE_LEVEL[row.role] ?? 0) < NEED_LEVEL[need]) {
    throw Errors.forbidden(`项目角色不足（需要 ${need}）`, { projectId, role: row.role });
  }
}

/** ProjectMember 与可信 Agent 项目角色的显式能力矩阵；两层都必须允许。 */
export async function assertProjectCapability(
  db: Queryable,
  auth: AuthContext,
  projectId: string,
  capability: string,
): Promise<void> {
  const member = (
    await db.query('SELECT role FROM project_members WHERE project_id = $1 AND account_id = $2', [
      projectId,
      auth.accountId,
    ])
  ).rows[0];
  if (!member) throw Errors.forbidden('不是该项目成员', { projectId });
  if (!auth.agentId) {
    if (!allowsCapability(MEMBER_CAPABILITIES[member.role], capability)) {
      throw Errors.forbidden('项目成员角色不允许该操作', { projectId, role: member.role, capability });
    }
    return;
  }

  // 绑定 Agent 时，ProjectMember 只决定该账户是否具备项目写基线；具体工种能力由
  // project_agent_roles 决定。否则项目成员模型没有 analyst/architect，可信 Agent 永远
  // 只能挂在 maintainer/owner 账户下，项目角色分配形同虚设。
  if ((ROLE_LEVEL[member.role] ?? 0) < NEED_LEVEL.write) {
    throw Errors.forbidden('Agent 所属项目成员缺少写权限基线', { projectId, role: member.role, capability });
  }

  const binding = (
    await db.query(
      `SELECT role FROM project_agent_roles
       WHERE project_id = $1 AND agent_id = $2 AND status = 'active'`,
      [projectId, auth.agentId],
    )
  ).rows[0];
  if (!binding || !allowsCapability(AGENT_CAPABILITIES[binding.role], capability)) {
    throw Errors.forbidden('Agent 项目角色不允许该操作', {
      projectId,
      agentId: auth.agentId,
      role: binding?.role ?? null,
      capability,
    });
  }
}

/** assertProjectCapability 的无异常版本，仅用于队列候选过滤；数据库异常仍向上抛出。 */
export async function hasProjectCapability(
  db: Queryable,
  auth: AuthContext,
  projectId: string,
  capability: string,
): Promise<boolean> {
  const member = (
    await db.query('SELECT role FROM project_members WHERE project_id = $1 AND account_id = $2', [
      projectId,
      auth.accountId,
    ])
  ).rows[0];
  if (!member) return false;
  if (!auth.agentId) return allowsCapability(MEMBER_CAPABILITIES[member.role], capability);
  if ((ROLE_LEVEL[member.role] ?? 0) < NEED_LEVEL.write) return false;
  const binding = (
    await db.query(
      `SELECT role FROM project_agent_roles
       WHERE project_id = $1 AND agent_id = $2 AND status = 'active'`,
      [projectId, auth.agentId],
    )
  ).rows[0];
  return Boolean(binding && allowsCapability(AGENT_CAPABILITIES[binding.role], capability));
}

/**
 * 独立验收 assignment 的角色口径。治理兜底不领取 assignment：
 * - 绑定 Agent：仅 acceptor / reviewer；
 * - 未绑定 Account Principal：仅 ProjectMember reviewer；
 * - Runner、developer、coordinator 及其他角色均不可领取，避免毒占唯一工作项。
 */
export async function acceptanceAssignmentRole(
  db: Queryable,
  auth: AuthContext,
  projectId: string,
): Promise<'acceptor' | 'reviewer' | null> {
  if (auth.runnerId) return null;
  if (auth.agentId) {
    const binding = (
      await db.query(
        `SELECT role FROM project_agent_roles
         WHERE project_id = $1 AND agent_id = $2 AND status = 'active'`,
        [projectId, auth.agentId],
      )
    ).rows[0];
    return binding && ['acceptor', 'reviewer'].includes(binding.role)
      ? binding.role as 'acceptor' | 'reviewer'
      : null;
  }
  const member = (
    await db.query('SELECT role FROM project_members WHERE project_id = $1 AND account_id = $2', [
      projectId,
      auth.accountId,
    ])
  ).rows[0];
  return member?.role === 'reviewer' ? 'reviewer' : null;
}
