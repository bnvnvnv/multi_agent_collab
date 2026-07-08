import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { getPool, withTransaction } from '../../database/db.js';
import { hashApiKey, requireScope } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { withIdempotency, writeAudit } from '../../common/infra.js';

function generateRawKey(): string {
  return `mac_${crypto.randomBytes(24).toString('base64url')}`;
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
    const result = await withTransaction(async (client) => {
      const dup = await client.query('SELECT 1 FROM accounts WHERE display_name = $1', [body.displayName]);
      if (dup.rows.length) throw Errors.conflict('ACCOUNT_EXISTS', '账户名已存在', { displayName: body.displayName });
      const account = (
        await client.query(
          `INSERT INTO accounts (display_name, email) VALUES ($1,$2) RETURNING id, display_name, email, status, created_at`,
          [body.displayName, body.email ?? null],
        )
      ).rows[0];
      const key = (
        await client.query(
          `INSERT INTO api_keys (account_id, name, key_hash, scopes) VALUES ($1,$2,$3,$4)
           RETURNING id, name, scopes, status, created_at`,
          [account.id, body.initialKeyName, hashApiKey(rawKey), ['*']],
        )
      ).rows[0];
      return { account, key };
    });
    res.status(201).json({
      account: toAccount(result.account),
      apiKey: { ...toApiKey(result.key), rawKey },
    });
  }),
);

/** 需要鉴权的账户与 Key 管理路由。 */
export const authRouter = Router();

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
      agents: agents.rows.map((a) => ({ id: a.id, name: a.name, role: a.role, createdAt: a.created_at })),
    });
  }),
);

authRouter.post(
  '/api-keys',
  h(async (req, res) => {
    requireScope(req.auth, 'api-key', 'create');
    const body = parseBody(
      z.object({
        name: z.string().min(1).max(100),
        scopes: z.array(z.string()).min(1).default(['*']),
        expiresAt: z.string().datetime().optional(),
      }),
      req.body,
    );
    const rawKey = generateRawKey();
    // 业务写入必须用传入的事务 client（R2 工程 P2：此前用 getPool 逃逸幂等事务，
    // 快照插入失败时重试会重复签发 Key）；rawKey 只随首次响应下发一次，
    // 幂等快照经 sanitizeSnapshot 剥离（重放返回 rawKey: null），避免明文入库 24h。
    const { result, replayed } = await withIdempotency(
      req,
      'api-key:create',
      async (client) => {
        const row = (
          await client.query(
            `INSERT INTO api_keys (account_id, name, key_hash, scopes, expires_at)
             VALUES ($1,$2,$3,$4,$5) RETURNING id, name, scopes, status, expires_at, created_at`,
            [req.auth.accountId, body.name, hashApiKey(rawKey), body.scopes, body.expiresAt ?? null],
          )
        ).rows[0];
        return { ...toApiKey(row), rawKey };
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
    const p = parsePagination(req);
    const total = (
      await getPool().query('SELECT count(*)::int AS n FROM api_keys WHERE account_id = $1', [req.auth.accountId])
    ).rows[0].n;
    const rows = await getPool().query(
      `SELECT id, name, scopes, status, expires_at, last_used_at, created_at, revoked_at
       FROM api_keys WHERE account_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
      [req.auth.accountId, p.pageSize, p.offset],
    );
    res.json(listResponse(rows.rows.map(toApiKey), total, p));
  }),
);

authRouter.delete(
  '/api-keys/:apiKeyId',
  h(async (req, res) => {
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

function toAccount(r: Record<string, unknown>) {
  return { id: r.id, displayName: r.display_name, email: r.email, status: r.status, createdAt: r.created_at };
}
function toApiKey(r: Record<string, unknown>) {
  return {
    id: r.id, name: r.name, scopes: r.scopes, status: r.status,
    expiresAt: r.expires_at ?? null, lastUsedAt: r.last_used_at ?? null,
    createdAt: r.created_at, revokedAt: r.revoked_at ?? null,
  };
}
