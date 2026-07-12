import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp } from '../test/setup.js';
import { getPool } from '../database/db.js';

let app: Express;

beforeAll(async () => {
  app = await createTestApp();
});

afterAll(destroyTestApp);

describe('账户注册幂等秘密恢复', () => {
  it('短期重放返回同一个 rawKey，数据库只保存脱敏快照和密文', async () => {
    const idempotencyKey = 'account-registration-recovery-0001';
    const body = { displayName: 'recoverable-account', email: 'recoverable@example.local' };
    const first = await request(app)
      .post('/api/v1/accounts')
      .set('Idempotency-Key', idempotencyKey)
      .send(body);
    const replay = await request(app)
      .post('/api/v1/accounts')
      .set('Idempotency-Key', idempotencyKey)
      .send(body);
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(replay.body.account.id).toBe(first.body.account.id);
    expect(replay.body.apiKey.id).toBe(first.body.apiKey.id);
    expect(replay.body.apiKey.rawKey).toBe(first.body.apiKey.rawKey);

    const record = (
      await getPool().query(
        `SELECT response_snapshot, response_secret_ciphertext, response_secret_key_id, response_secret_expires_at
           FROM idempotency_records
          WHERE account_id IS NULL AND subject_key = 'public:accounts' AND idempotency_key = $1`,
        [idempotencyKey],
      )
    ).rows[0];
    expect(record.response_snapshot.apiKey.rawKey).toBeNull();
    expect(record.response_secret_ciphertext).toBeTruthy();
    expect(record.response_secret_key_id).toBeTruthy();
    expect(new Date(record.response_secret_expires_at).getTime()).toBeGreaterThan(Date.now());
    expect(JSON.stringify(record)).not.toContain(first.body.apiKey.rawKey);
  });

  it('恢复窗口过期后不重复创建账户，但不再返回 rawKey', async () => {
    const idempotencyKey = 'account-registration-expiry-0001';
    const body = { displayName: 'expired-recovery-account' };
    const first = await request(app)
      .post('/api/v1/accounts')
      .set('Idempotency-Key', idempotencyKey)
      .send(body);
    await getPool().query(
      `UPDATE idempotency_records SET response_secret_expires_at = now() - interval '1 second'
        WHERE account_id IS NULL AND subject_key = 'public:accounts' AND idempotency_key = $1`,
      [idempotencyKey],
    );
    const replay = await request(app)
      .post('/api/v1/accounts')
      .set('Idempotency-Key', idempotencyKey)
      .send(body);
    expect(replay.status).toBe(201);
    expect(replay.body.account.id).toBe(first.body.account.id);
    expect(replay.body.apiKey.rawKey).toBeNull();
    const count = (
      await getPool().query(`SELECT count(*)::int AS n FROM accounts WHERE display_name = $1`, [body.displayName])
    ).rows[0].n;
    expect(count).toBe(1);
  });

  it('100 个并发注册重试只创建一个账户和一个初始 Key', async () => {
    const idempotencyKey = 'account-registration-concurrent-0001';
    const body = { displayName: 'concurrent-registration-account', email: 'concurrent-account@example.local' };
    const responses = await Promise.all(
      Array.from({ length: 100 }, () =>
        request(app)
          .post('/api/v1/accounts')
          .set('Idempotency-Key', idempotencyKey)
          .send(body),
      ),
    );
    expect(new Set(responses.map((response) => response.status))).toEqual(new Set([201]));
    expect(new Set(responses.map((response) => response.body.account.id)).size).toBe(1);
    expect(new Set(responses.map((response) => response.body.apiKey.id)).size).toBe(1);
    expect(new Set(responses.map((response) => response.body.apiKey.rawKey)).size).toBe(1);

    const counts = (
      await getPool().query(
        `SELECT
           (SELECT count(*)::int FROM accounts WHERE display_name = $1) AS accounts,
           (SELECT count(*)::int FROM api_keys k JOIN accounts a ON a.id = k.account_id WHERE a.display_name = $1) AS keys,
           (SELECT count(*)::int FROM idempotency_records
             WHERE account_id IS NULL AND subject_key = 'public:accounts' AND idempotency_key = $2) AS records`,
        [body.displayName, idempotencyKey],
      )
    ).rows[0];
    expect(counts).toEqual({ accounts: 1, keys: 1, records: 1 });
  }, 20_000);
});
