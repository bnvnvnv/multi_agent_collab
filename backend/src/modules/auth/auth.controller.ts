import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool } from '../../database/db.js';
import { getConfig } from '../../config.js';
import { hashApiKey, requireScope, type AuthContext } from '../../common/auth.js';
import { AppError, Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { withIdempotency, withPublicIdempotency, writeAudit } from '../../common/infra.js';
import { reserveLoginFailureLimits } from '../../common/rate-limit.js';

function generateRawKey(): string {
  return `mac_${crypto.randomBytes(24).toString('base64url')}`;
}

const INITIAL_KEY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// 首个账户 Key 保持现有端到端引导能力，但不再使用会自动覆盖未来权限的全局 '*'。
const INITIAL_KEY_SCOPES = [
  'api-key:*', 'project:*', 'repository:*', 'requirement:*', 'feature:*', 'design:*', 'contract:*',
  'task:*', 'changeset:*', 'test_case:*', 'test_run:*', 'review:*', 'issue:*', 'change_request:*',
  'conflict:*', 'canvas:*', 'test_data:*', 'test_environment:*', 'ci_run:*', 'decision:*',
  'runner:*', 'document_edit_session:*',
];

const apiKeyScopeSchema = z.string().regex(
  /^[a-z][a-z0-9_-]*:(?:[a-z][a-z0-9_-]*|\*)$/,
  'scope 必须使用 resource:action 格式',
);
const apiKeyExpirySchema = z.string().datetime().refine(
  (value) => new Date(value).getTime() > Date.now(),
  'expiresAt 必须晚于当前时间',
);
const agentRoleSchema = z.enum(['analyst', 'developer', 'reviewer', 'tester', 'acceptor', 'architect', 'coordinator']);
const projectIdsSchema = z.array(z.string().uuid()).min(1).max(100)
  .refine((ids) => new Set(ids).size === ids.length, 'projectIds 不允许重复');
const SESSION_TTL_SECONDS = 8 * 60 * 60;

function cookieValue(req: { headers: { cookie?: string } }, name: string): string | null {
  const cookie = req.headers.cookie;
  if (!cookie) return null;
  for (const part of cookie.split(';')) {
    const separator = part.indexOf('=');
    if (separator >= 0 && part.slice(0, separator).trim() === name) {
      return decodeURIComponent(part.slice(separator + 1).trim());
    }
  }
  return null;
}

function sessionCookies(sessionToken: string, csrfToken: string, maxAge = SESSION_TTL_SECONDS): string[] {
  const secure = getConfig().sessionCookieSecure;
  const common = `Path=/; Max-Age=${maxAge}; SameSite=Strict${secure ? '; Secure' : ''}`;
  return [
    `macs_session=${encodeURIComponent(sessionToken)}; ${common}; HttpOnly`,
    `macs_csrf=${encodeURIComponent(csrfToken)}; ${common}`,
  ];
}

function assertAccountPrincipal(auth: AuthContext): void {
  if (auth.agentId || auth.runnerId) throw Errors.forbidden('机器 Principal 不得管理账户凭证');
}

function assertScopesDelegable(auth: AuthContext, requested: string[]): void {
  for (const scope of requested) {
    const [resource, action] = scope.split(':', 2);
    const covered = auth.scopes.includes('*') || auth.scopes.includes(scope) || auth.scopes.includes(`${resource}:*`)
      || ((action === 'create' || action === 'update') && auth.scopes.includes(`${resource}:write`));
    if (!covered) throw Errors.forbidden('不能签发超出当前凭证范围的 scope', { scope });
  }
}

async function assertProjectsDelegable(
  client: pg.PoolClient,
  accountId: string,
  projectIds: string[],
  agentId?: string,
): Promise<void> {
  const allowed = await client.query(
    `SELECT pm.project_id
       FROM project_members pm
      WHERE pm.account_id = $1 AND pm.project_id = ANY($2::uuid[])`,
    [accountId, projectIds],
  );
  const allowedIds = new Set(allowed.rows.map((row) => row.project_id as string));
  const deniedProjectIds = projectIds.filter((projectId) => !allowedIds.has(projectId));
  if (deniedProjectIds.length) {
    throw Errors.forbidden('不能为非成员项目签发 API Key', { projectIds: deniedProjectIds });
  }
  if (!agentId) return;
  const bindings = await client.query(
    `SELECT project_id FROM project_agent_roles
      WHERE agent_id = $1 AND project_id = ANY($2::uuid[]) AND status = 'active'`,
    [agentId, projectIds],
  );
  const boundIds = new Set(bindings.rows.map((row) => row.project_id as string));
  const unassignedProjectIds = projectIds.filter((projectId) => !boundIds.has(projectId));
  if (unassignedProjectIds.length) {
    throw Errors.forbidden('Agent 未被分配到所选项目', { projectIds: unassignedProjectIds, agentId });
  }
}

async function insertApiKeyProjectScopes(client: pg.PoolClient, apiKeyId: string, projectIds: string[]): Promise<void> {
  await client.query(
    `INSERT INTO api_key_project_scopes (api_key_id, project_id)
     SELECT $1, project_id FROM unnest($2::uuid[]) AS project_id`,
    [apiKeyId, projectIds],
  );
}

function secureTokenEqual(actual: unknown, expected: string): boolean {
  if (typeof actual !== 'string') return false;
  const left = Buffer.from(actual);
  const right = Buffer.from(expected);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

async function assertAccountRegistrationAllowed(client: pg.PoolClient, bootstrapToken: unknown): Promise<void> {
  const config = getConfig();
  if (config.allowPublicAccountRegistration) return;
  await client.query(`SELECT pg_advisory_xact_lock(hashtext('account-bootstrap'))`);
  const count = (await client.query('SELECT count(*)::int AS n FROM accounts')).rows[0].n as number;
  const expected = config.bootstrapToken;
  if (count !== 0 || !expected || !secureTokenEqual(bootstrapToken, expected)) {
    throw Errors.forbidden('公开账户注册已关闭');
  }
}

function isUniqueViolation(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === '23505';
}

/** 无需鉴权的引导路由：账户注册（同时签发初始 API Key，明文仅此一次返回）。 */
export const publicAuthRouter = Router();

publicAuthRouter.post(
  '/accounts',
  h(async (req, res) => {
    const body = parseBody(
      z.object({
        displayName: z.string().min(1).max(100),
        email: z.string().email().optional(),
        initialKeyName: z.string().min(1).max(100).default('default'),
      }),
      req.body,
    );
    const rawKey = generateRawKey();
    const initialKeyExpiresAt = new Date(Date.now() + INITIAL_KEY_TTL_MS).toISOString();
    const { result } = await withPublicIdempotency(
      req,
      'account:create',
      'public:accounts',
      async (client) => {
        await assertAccountRegistrationAllowed(client, req.headers['x-bootstrap-token']);
        const dup = await client.query('SELECT 1 FROM accounts WHERE display_name = $1', [body.displayName]);
        if (dup.rows.length) throw Errors.conflict('ACCOUNT_EXISTS', '账户名已存在', { displayName: body.displayName });
        const account = (
          await client.query(
            `INSERT INTO accounts (display_name, email)
             VALUES ($1,$2) RETURNING id, display_name, email, status, created_at`,
            [body.displayName, body.email ?? null],
          )
        ).rows[0];
        const key = (
          await client.query(
            `INSERT INTO api_keys (account_id, name, key_hash, scopes, expires_at) VALUES ($1,$2,$3,$4,$5)
             RETURNING id, name, scopes, status, expires_at, created_at`,
            [account.id, body.initialKeyName, hashApiKey(rawKey), INITIAL_KEY_SCOPES, initialKeyExpiresAt],
          )
        ).rows[0];
        return { account: toAccount(account), apiKey: { ...toApiKey(key), rawKey: rawKey as string | null } };
      },
      {
        sanitizeSnapshot: (value) => ({
          ...value,
          apiKey: { ...value.apiKey, rawKey: null },
        }),
        recoverableSecret: {
          extract: (value) => value.apiKey.rawKey,
          restore: (value, secret) => ({ ...value, apiKey: { ...value.apiKey, rawKey: secret } }),
          ttlSeconds: 600,
        },
      },
    );
    res.status(201).json(result);
  }),
);

publicAuthRouter.post(
  '/sessions',
  h(async (req, res) => {
    const body = parseBody(z.object({ apiKey: z.string().min(1).max(512) }), req.body);
    const loginLimit = await reserveLoginFailureLimits(req, res, body.apiKey);
    let quotaRefunded = false;
    try {
      const keyHash = hashApiKey(body.apiKey);
      const sessionToken = `hs_${crypto.randomBytes(32).toString('base64url')}`;
      const csrfToken = crypto.randomBytes(32).toString('base64url');
      const { result } = await withPublicIdempotency(
        req,
        'session:create',
        `api-key:${keyHash}`,
        async (client) => {
          const principal = (
            await client.query(
              `SELECT k.id AS api_key_id, k.account_id, k.status AS key_status, k.expires_at,
                      k.bound_agent_id, k.bound_runner_id,
                      a.display_name, a.email, a.status AS account_status, a.created_at
                 FROM api_keys k JOIN accounts a ON a.id = k.account_id
                WHERE k.key_hash = $1`,
              [keyHash],
            )
          ).rows[0];
          if (
            !principal || principal.key_status !== 'active' || principal.account_status !== 'active'
            || (principal.expires_at && new Date(principal.expires_at) <= new Date())
          ) throw Errors.unauthorized();
          if (principal.bound_agent_id || principal.bound_runner_id) {
            throw Errors.forbidden('机器 Principal API Key 不能创建浏览器会话');
          }
          const expiresAt = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();
          await client.query(
            `INSERT INTO human_sessions
               (account_id, api_key_id, token_hash, csrf_hash, expires_at)
             VALUES ($1,$2,$3,$4,$5)`,
            [principal.account_id, principal.api_key_id, hashApiKey(sessionToken), hashApiKey(csrfToken), expiresAt],
          );
          return {
            account: toAccount({
              id: principal.account_id,
              display_name: principal.display_name,
              email: principal.email,
              status: principal.account_status,
              created_at: principal.created_at,
            }),
            sessionToken: sessionToken as string | null,
            csrfToken: csrfToken as string | null,
            expiresAt,
          };
        },
        {
          sanitizeSnapshot: (value) => ({ ...value, sessionToken: null, csrfToken: null }),
          recoverableSecret: {
            extract: (value) => value.sessionToken && value.csrfToken
              ? JSON.stringify({ sessionToken: value.sessionToken, csrfToken: value.csrfToken })
              : null,
            restore: (value, secret) => {
              if (!secret) return { ...value, sessionToken: null, csrfToken: null };
              const restored = JSON.parse(secret) as { sessionToken: string; csrfToken: string };
              return { ...value, ...restored };
            },
            ttlSeconds: 600,
          },
        },
      );
      if (!result.sessionToken || !result.csrfToken) {
        throw Errors.conflict('SESSION_RETRY_EXPIRED', '登录重试窗口已过期，请重新提交并使用新的 Idempotency-Key');
      }
      await loginLimit.limiter.refundMany(loginLimit.reservations);
      quotaRefunded = true;
      res.setHeader('Set-Cookie', sessionCookies(result.sessionToken, result.csrfToken));
      res.status(201).json({ account: result.account, csrfToken: result.csrfToken, expiresAt: result.expiresAt });
    } catch (error) {
      const retainsFailureQuota = error instanceof AppError && (error.httpStatus === 401 || error.httpStatus === 403);
      if (!quotaRefunded && !retainsFailureQuota) {
        await loginLimit.limiter.refundMany(loginLimit.reservations);
      }
      throw error;
    }
  }),
);

/** 需要鉴权的账户与 Key 管理路由。 */
export const authRouter = Router();

authRouter.delete(
  '/sessions/current',
  h(async (req, res) => {
    if (req.auth.authMethod !== 'session') throw Errors.invalidState('当前请求不是浏览器会话');
    const token = cookieValue(req, 'macs_session');
    if (token) {
      await getPool().query(
        `UPDATE human_sessions SET status = 'revoked', revoked_at = now()
         WHERE token_hash = $1 AND status = 'active'`,
        [hashApiKey(token)],
      );
    }
    res.setHeader('Set-Cookie', sessionCookies('', '', 0));
    res.json({ status: 'revoked' });
  }),
);

authRouter.get(
  '/accounts/me',
  h(async (req, res) => {
    const row = (
      await getPool().query('SELECT id, display_name, email, status, created_at FROM accounts WHERE id = $1', [
        req.auth.accountId,
      ])
    ).rows[0];
    if (!row) throw Errors.notFound('账户');
    const agents = await getPool().query(
      'SELECT id, name, role, created_at FROM agent_identities WHERE account_id = $1 ORDER BY created_at',
      [req.auth.accountId],
    );
    res.json({
      ...toAccount(row),
      currentApiKeyId: req.auth.apiKeyId,
      currentAgentId: req.auth.agentId,
      currentAgentRole: req.auth.agentRole,
      currentRunnerId: req.auth.runnerId,
      agents: agents.rows.map((a) => ({ id: a.id, name: a.name, role: a.role, createdAt: a.created_at })),
    });
  }),
);

authRouter.post(
  '/api-keys',
  h(async (req, res) => {
    assertAccountPrincipal(req.auth);
    requireScope(req.auth, 'api-key', 'create');
    const body = parseBody(
      z.object({
        name: z.string().min(1).max(100),
        scopes: z.array(apiKeyScopeSchema).min(1).max(64)
          .refine((scopes) => !scopes.includes('*'), '不允许签发全局 * scope'),
        projectIds: projectIdsSchema,
        expiresAt: apiKeyExpirySchema,
      }),
      req.body,
    );
    assertScopesDelegable(req.auth, body.scopes);
    const rawKey = generateRawKey();
    // 业务写入必须用传入的事务 client；使用 getPool 会逃逸幂等事务，
    // 快照插入失败时重试会重复签发 Key）；rawKey 只随首次响应下发一次，
    // 幂等快照经 sanitizeSnapshot 剥离（重放返回 rawKey: null），避免明文入库 24h。
    const { result, replayed } = await withIdempotency(
      req,
      'api-key:create',
      async (client) => {
        await assertProjectsDelegable(client, req.auth.accountId, body.projectIds);
        const row = (
          await client.query(
            `INSERT INTO api_keys (account_id, name, key_hash, scopes, expires_at)
             VALUES ($1,$2,$3,$4,$5) RETURNING id, name, scopes, status, expires_at, created_at`,
            [req.auth.accountId, body.name, hashApiKey(rawKey), body.scopes, body.expiresAt],
          )
        ).rows[0];
        await insertApiKeyProjectScopes(client, row.id, body.projectIds);
        return { ...toApiKey({ ...row, project_ids: body.projectIds }), rawKey };
      },
      {
        sanitizeSnapshot: (value) => ({ ...(value as Record<string, unknown>), rawKey: null }),
      },
    );
    // 审计移到事务成功之后（避免回滚后残留成功审计）；重放不重复记
    if (!replayed) {
      await writeAudit(req.auth, {
        action: 'api_key.created',
        targetType: 'api_key',
        targetId: (result as { id: string }).id,
        success: true,
      });
    }
    res.status(201).json(result);
  }),
);

authRouter.get(
  '/api-keys',
  h(async (req, res) => {
    assertAccountPrincipal(req.auth);
    const p = parsePagination(req);
    const total = (
      await getPool().query('SELECT count(*)::int AS n FROM api_keys WHERE account_id = $1', [req.auth.accountId])
    ).rows[0].n;
    const rows = await getPool().query(
      `SELECT id, name, scopes, status, expires_at, last_used_at, created_at, revoked_at,
              bound_agent_id, bound_runner_id,
              COALESCE((SELECT array_agg(aks.project_id ORDER BY aks.project_id)
                          FROM api_key_project_scopes aks WHERE aks.api_key_id = api_keys.id), '{}') AS project_ids
       FROM api_keys WHERE account_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      [req.auth.accountId, p.pageSize, p.offset],
    );
    res.json(listResponse(rows.rows.map(toApiKey), total, p));
  }),
);

authRouter.delete(
  '/api-keys/:apiKeyId',
  h(async (req, res) => {
    assertAccountPrincipal(req.auth);
    requireScope(req.auth, 'api-key', 'delete');
    const row = (
      await getPool().query(
        `UPDATE api_keys SET status = 'revoked', revoked_at = now()
         WHERE id = $1 AND account_id = $2 AND status = 'active' RETURNING id`,
        [pathParam(req, 'apiKeyId'), req.auth.accountId],
      )
    ).rows[0];
    if (!row) throw Errors.notFound('API Key', pathParam(req, 'apiKeyId'));
    await writeAudit(req.auth, { action: 'api_key.revoked', targetType: 'api_key', targetId: row.id, success: true });
    res.json({ id: row.id, status: 'revoked' });
  }),
);

authRouter.post(
  '/agent-identities',
  h(async (req, res) => {
    assertAccountPrincipal(req.auth);
    requireScope(req.auth, 'api-key', 'create');
    const body = parseBody(
      z.object({ name: z.string().trim().min(1).max(100), role: agentRoleSchema }),
      req.body,
    );
    try {
      const { result } = await withIdempotency(req, 'agent-identity:create', async (client) => {
        const row = (
          await client.query(
            `INSERT INTO agent_identities (account_id, name, role, created_by_account_id)
             VALUES ($1,$2,$3,$1)
             RETURNING id, account_id, name, role, status, created_at`,
            [req.auth.accountId, body.name, body.role],
          )
        ).rows[0];
        return toAgentIdentity(row);
      });
      res.status(201).json(result);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw Errors.conflict('AGENT_IDENTITY_EXISTS', '同名的活跃 Agent Identity 已存在', { name: body.name });
      }
      throw error;
    }
  }),
);

authRouter.get(
  '/agent-identities',
  h(async (req, res) => {
    assertAccountPrincipal(req.auth);
    const p = parsePagination(req);
    const total = (
      await getPool().query(`SELECT count(*)::int AS n FROM agent_identities WHERE account_id = $1`, [req.auth.accountId])
    ).rows[0].n;
    const rows = await getPool().query(
      `SELECT id, account_id, name, role, status, created_at
       FROM agent_identities WHERE account_id = $1 ORDER BY created_at LIMIT $2 OFFSET $3`,
      [req.auth.accountId, p.pageSize, p.offset],
    );
    res.json(listResponse(rows.rows.map(toAgentIdentity), total, p));
  }),
);

authRouter.post(
  '/agent-identities/:agentId/api-keys',
  h(async (req, res) => {
    assertAccountPrincipal(req.auth);
    requireScope(req.auth, 'api-key', 'create');
    const body = parseBody(
      z.object({
        name: z.string().min(1).max(100),
        scopes: z.array(apiKeyScopeSchema).min(1).max(64)
          .refine((scopes) => !scopes.includes('*'), '不允许签发全局 * scope'),
        projectIds: projectIdsSchema,
        expiresAt: apiKeyExpirySchema,
      }),
      req.body,
    );
    assertScopesDelegable(req.auth, body.scopes);
    const rawKey = generateRawKey();
    const agentId = pathParam(req, 'agentId');
    const { result, replayed } = await withIdempotency(
      req,
      'agent-api-key:create',
      async (client) => {
        const identity = (
          await client.query(
            `SELECT id FROM agent_identities WHERE id = $1 AND account_id = $2 AND status = 'active'`,
            [agentId, req.auth.accountId],
          )
        ).rows[0];
        if (!identity) throw Errors.notFound('Agent Identity', agentId);
        await assertProjectsDelegable(client, req.auth.accountId, body.projectIds, agentId);
        const row = (
          await client.query(
            `INSERT INTO api_keys (account_id, name, key_hash, scopes, expires_at, bound_agent_id)
             VALUES ($1,$2,$3,$4,$5,$6)
             RETURNING id, name, scopes, status, expires_at, created_at, bound_agent_id`,
            [req.auth.accountId, body.name, hashApiKey(rawKey), body.scopes, body.expiresAt, agentId],
          )
        ).rows[0];
        await insertApiKeyProjectScopes(client, row.id, body.projectIds);
        return { ...toApiKey({ ...row, project_ids: body.projectIds }), rawKey };
      },
      { sanitizeSnapshot: (value) => ({ ...(value as Record<string, unknown>), rawKey: null }) },
    );
    if (!replayed) {
      await writeAudit(req.auth, {
        action: 'agent_api_key.created', targetType: 'api_key',
        targetId: (result as { id: string }).id, success: true,
      });
    }
    res.status(201).json(result);
  }),
);

function toAccount(r: Record<string, unknown>) {
  return { id: r.id, displayName: r.display_name, email: r.email, status: r.status, createdAt: r.created_at };
}
function toApiKey(r: Record<string, unknown>) {
  return {
    id: r.id, name: r.name, scopes: r.scopes, status: r.status,
    expiresAt: r.expires_at ?? null, lastUsedAt: r.last_used_at ?? null,
    createdAt: r.created_at, revokedAt: r.revoked_at ?? null,
    boundAgentId: r.bound_agent_id ?? null, boundRunnerId: r.bound_runner_id ?? null,
    projectIds: r.project_ids ?? [],
  };
}
function toAgentIdentity(r: Record<string, unknown>) {
  return {
    id: r.id, accountId: r.account_id, name: r.name, role: r.role,
    status: r.status, createdAt: r.created_at,
  };
}
