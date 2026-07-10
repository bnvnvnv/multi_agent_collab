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
  agentId: string | null;
  agentName: string | null;
  agentRole: string | null;
}

declare module 'express-serve-static-core' {
  interface Request {
    auth: AuthContext;
  }
}

export function hashApiKey(raw: string): string {
  return crypto.createHash('sha256').update(raw).digest('hex');
}

/**
 * 鉴权中间件：API Key 只接受 Authorization: Bearer 头（禁止 URL/请求体携带）。
 * Agent 身份经 X-Agent-Name / X-Agent-Role 头声明，按 (api_key_id, name) 自动注册/复用
 * （11_AGENT_IDENTITY §2：一个 Key 可被多个 Agent 使用，身份与凭证分离）。
 */
export async function authMiddleware(req: Request, _res: Response, next: NextFunction): Promise<void> {
  try {
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) throw Errors.unauthorized();
    const rawKey = header.slice('Bearer '.length).trim();
    if (!rawKey) throw Errors.unauthorized();

    const pool = getPool();
    const keyRow = (
      await pool.query(
        `SELECT k.id, k.account_id, k.scopes, k.status, k.expires_at, a.display_name
         FROM api_keys k JOIN accounts a ON a.id = k.account_id
         WHERE k.key_hash = $1`,
        [hashApiKey(rawKey)],
      )
    ).rows[0];
    if (!keyRow || keyRow.status !== 'active') throw Errors.unauthorized();
    if (keyRow.expires_at && new Date(keyRow.expires_at) < new Date()) throw Errors.unauthorized('API Key 已过期');

    let agentId: string | null = null;
    let agentName: string | null = null;
    let agentRole: string | null = null;
    const headerAgentName = req.headers['x-agent-name'];
    if (typeof headerAgentName === 'string' && headerAgentName.trim()) {
      agentName = headerAgentName.trim();
      agentRole = typeof req.headers['x-agent-role'] === 'string' ? req.headers['x-agent-role'] : 'developer';
      const found = (
        await pool.query(`SELECT id, role FROM agent_identities WHERE api_key_id = $1 AND name = $2`, [
          keyRow.id,
          agentName,
        ])
      ).rows[0];
      if (found) {
        agentId = found.id;
        agentRole = found.role;
      } else {
        agentId = (
          await pool.query(
            `INSERT INTO agent_identities (account_id, api_key_id, name, role) VALUES ($1,$2,$3,$4) RETURNING id`,
            [keyRow.account_id, keyRow.id, agentName, agentRole],
          )
        ).rows[0].id;
      }
    }

    pool
      .query('UPDATE api_keys SET last_used_at = now() WHERE id = $1', [keyRow.id])
      .catch(() => undefined);

    req.auth = {
      accountId: keyRow.account_id,
      accountName: keyRow.display_name,
      apiKeyId: keyRow.id,
      scopes: keyRow.scopes ?? [],
      agentId,
      agentName,
      agentRole,
    };
    next();
  } catch (err) {
    next(err);
  }
}

/**
 * Key scope 检查（判定链第 1 层）：'*' 全通；'resource:write' 是 create+update 的别名；
 * 'resource:*' 覆盖该资源全部动作。
 */
export function requireScope(auth: AuthContext, resource: string, action: string): void {
  const s = auth.scopes;
  if (s.includes('*') || s.includes(`${resource}:*`) || s.includes(`${resource}:${action}`)) return;
  if ((action === 'create' || action === 'update') && s.includes(`${resource}:write`)) return;
  throw Errors.forbidden(`API Key 缺少权限 ${resource}:${action}`, { required: `${resource}:${action}` });
}

/** 自评隔离粒度（D1，projects.review_isolation）：agent 最宽（默认）→ account 最严。 */
export type ReviewIsolation = 'agent' | 'api_key' | 'account';

/** 提交人/处理人三元组（changeset submitted_by_* / 文档 updated_by_* / issue resolvedBy*）。 */
export interface ActorTriple {
  accountId: unknown;
  apiKeyId: unknown;
  agentId: unknown;
}

export async function getReviewIsolation(db: Queryable, projectId: string): Promise<ReviewIsolation> {
  const row = (await db.query(`SELECT review_isolation FROM projects WHERE id = $1`, [projectId])).rows[0];
  return (row?.review_isolation as ReviewIsolation) ?? 'agent';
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

/** ProjectMember 项目角色检查（判定链第 2 层）。 */
export async function assertProjectRole(
  db: Queryable,
  auth: AuthContext,
  projectId: string,
  need: 'read' | 'write' | 'admin',
): Promise<void> {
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
