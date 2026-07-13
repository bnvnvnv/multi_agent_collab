import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import { getPool } from '../../database/db.js';
import { assertProjectCapability, hashApiKey, type AuthContext } from '../../common/auth.js';
import { submitReviewDecision } from '../../test/helpers.js';

let app: Express;
let projectId: string;

const futureExpiry = () => new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

type BrowserSession = {
  csrfToken: string;
  sessionCookie: string;
  csrfCookie: string;
  sessionToken: string;
  setCookies: string[];
};

function getSetCookies(response: { headers: Record<string, unknown> }): string[] {
  const value = response.headers['set-cookie'];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  return typeof value === 'string' ? [value] : [];
}

function findCookie(setCookies: string[], name: string): string {
  const cookie = setCookies.find((item) => item.startsWith(`${name}=`));
  expect(cookie, `缺少 ${name} Set-Cookie`).toBeDefined();
  return cookie!;
}

function cookiePair(setCookie: string): string {
  return setCookie.split(';', 1)[0];
}

function cookieToken(cookie: string): string {
  return decodeURIComponent(cookiePair(cookie).slice(cookiePair(cookie).indexOf('=') + 1));
}

async function withEnvironment<T>(
  overrides: Record<string, string | undefined>,
  run: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function createBrowserSession(apiKey = 'dev-key'): Promise<BrowserSession> {
  const response = await request(app).post('/api/v1/sessions').send({ apiKey });
  expect(response.status).toBe(201);
  expect(typeof response.body.csrfToken).toBe('string');
  expect(response.body).not.toHaveProperty('sessionToken');
  expect(response.body).not.toHaveProperty('apiKey');
  const setCookies = getSetCookies(response);
  const sessionSetCookie = findCookie(setCookies, 'macs_session');
  const csrfSetCookie = findCookie(setCookies, 'macs_csrf');
  return {
    csrfToken: response.body.csrfToken,
    sessionCookie: cookiePair(sessionSetCookie),
    csrfCookie: cookiePair(csrfSetCookie),
    sessionToken: cookieToken(sessionSetCookie),
    setCookies,
  };
}

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
});
afterAll(destroyTestApp);

describe('账户与 API Key', () => {
  it('无 Authorization 头返回 401', async () => {
    const res = await request(app).get('/api/v1/accounts/me');
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHORIZED');
  });

  it('注册账户返回 201 且初始 Key 可用', async () => {
    const res = await request(app)
      .post('/api/v1/accounts')
      .send({ displayName: 'alice', email: 'alice@example.local' });
    expect(res.status).toBe(201);
    expect(res.body.apiKey.rawKey).toMatch(/^mac_/);
    expect(res.body.apiKey.scopes).not.toContain('*');
    expect(new Date(res.body.apiKey.expiresAt).getTime()).toBeGreaterThan(Date.now());

    const me = await request(app)
      .get('/api/v1/accounts/me')
      .set('Authorization', `Bearer ${res.body.apiKey.rawKey}`);
    expect(me.status).toBe(200);
    expect(me.body.displayName).toBe('alice');
  });

  it('重复账户名返回 409', async () => {
    const res = await request(app).post('/api/v1/accounts').send({ displayName: 'alice' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ACCOUNT_EXISTS');
  });

  it('创建/列表/吊销 API Key 全链路', async () => {
    const created = await request(app)
      .post('/api/v1/api-keys')
      .set(DEV_AUTH)
      .send({ name: 'ci-key', scopes: ['requirement:read'], projectIds: [projectId], expiresAt: futureExpiry() });
    expect(created.status).toBe(201);
    const rawKey = created.body.rawKey;

    const list = await request(app).get('/api/v1/api-keys').set(DEV_AUTH);
    expect(list.status).toBe(200);
    expect(list.body.total).toBeGreaterThanOrEqual(2);
    expect(list.body.items.some((k: { name: string }) => k.name === 'ci-key')).toBe(true);

    // 受限 scope 的 key 无权创建项目
    const denied = await request(app)
      .post('/api/v1/projects')
      .set('Authorization', `Bearer ${rawKey}`)
      .send({ name: 'nope' });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('FORBIDDEN');

    const revoked = await request(app).delete(`/api/v1/api-keys/${created.body.id}`).set(DEV_AUTH);
    expect(revoked.status).toBe(200);

    const afterRevoke = await request(app).get('/api/v1/accounts/me').set('Authorization', `Bearer ${rawKey}`);
    expect(afterRevoke.status).toBe(401);
  });

  it('X-Agent-* 不创建身份，也不能为未绑定 Key 选择身份', async () => {
    const response = await request(app)
      .get('/api/v1/accounts/me')
      .set(DEV_AUTH)
      .set('X-Agent-Name', 'tester-agent')
      .set('X-Agent-Role', 'tester');
    expect(response.status).toBe(200);
    expect(response.body.currentAgentId).toBeNull();
    const count = (
      await getPool().query(`SELECT count(*)::int AS n FROM agent_identities WHERE name = 'tester-agent'`)
    ).rows[0].n;
    expect(count).toBe(0);
  });

  it('公开 accounts 在非空库默认关闭，仅测试显式开关可开放', async () => {
    const previous = process.env.ALLOW_PUBLIC_ACCOUNT_REGISTRATION;
    delete process.env.ALLOW_PUBLIC_ACCOUNT_REGISTRATION;
    const denied = await request(app).post('/api/v1/accounts').send({ displayName: 'closed-registration' });
    if (previous === undefined) delete process.env.ALLOW_PUBLIC_ACCOUNT_REGISTRATION;
    else process.env.ALLOW_PUBLIC_ACCOUNT_REGISTRATION = previous;
    expect(denied.status).toBe(403);
  });

  it('创建 API Key 必须显式提供有限 scopes 和未来 expiresAt', async () => {
    const missing = await request(app).post('/api/v1/api-keys').set(DEV_AUTH).send({ name: 'unsafe-default' });
    expect(missing.status).toBe(400);

    const wildcard = await request(app)
      .post('/api/v1/api-keys')
      .set(DEV_AUTH)
      .send({ name: 'wildcard', scopes: ['*'], expiresAt: futureExpiry() });
    expect(wildcard.status).toBe(400);

    const expired = await request(app)
      .post('/api/v1/api-keys')
      .set(DEV_AUTH)
      .send({ name: 'expired', scopes: ['task:read'], expiresAt: new Date(Date.now() - 1000).toISOString() });
    expect(expired.status).toBe(400);
  });
});

type TrustedAgent = {
  identity: { id: string; accountId: string; role: string };
  key: { id: string; rawKey: string };
  auth: { Authorization: string };
};

async function createTrustedAgent(
  name: string,
  role: 'analyst' | 'developer' | 'reviewer' | 'tester' | 'architect',
): Promise<TrustedAgent> {
  const identity = await request(app)
    .post('/api/v1/agent-identities')
    .set(DEV_AUTH)
    .send({ name, role });
  expect(identity.status).toBe(201);
  const assigned = await request(app)
    .post(`/api/v1/projects/${projectId}/agent-roles`)
    .set(DEV_AUTH)
    .send({ agentId: identity.body.id, role });
  expect(assigned.status).toBe(201);
  const scopes = [
    'requirement:read', 'requirement:create', 'requirement:update', 'requirement:submit',
    'feature:read', 'feature:create', 'feature:update',
    'design:read', 'design:create', 'design:update', 'design:submit', 'design:freeze',
    'contract:read',
    'contract:create', 'contract:approve', 'task:create', 'task:approve',
    'review:read', 'review:create', 'test_case:create', 'test_run:create',
  ];
  const key = await request(app)
    .post(`/api/v1/agent-identities/${identity.body.id}/api-keys`)
    .set(DEV_AUTH)
      .send({ name: `${name}-key`, scopes, projectIds: [projectId], expiresAt: futureExpiry() });
  expect(key.status).toBe(201);
  return { identity: identity.body, key: key.body, auth: { Authorization: `Bearer ${key.body.rawKey}` } };
}

describe('Human Session、Cookie 鉴权与 CSRF', () => {
  it('Human API Key 可兑换安全 Cookie，响应和数据库均不保存明文 session token', async () => {
    const session = await createBrowserSession();
    const sessionSetCookie = findCookie(session.setCookies, 'macs_session');
    const csrfSetCookie = findCookie(session.setCookies, 'macs_csrf');

    expect(session.sessionToken).toMatch(/^hs_[A-Za-z0-9_-]+$/);
    expect(session.csrfToken).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(cookieToken(csrfSetCookie)).toBe(session.csrfToken);
    expect(sessionSetCookie).toContain('Path=/');
    expect(sessionSetCookie).toContain('SameSite=Strict');
    expect(sessionSetCookie).toContain('HttpOnly');
    expect(sessionSetCookie).not.toContain('Secure');
    expect(csrfSetCookie).toContain('SameSite=Strict');
    expect(csrfSetCookie).not.toContain('HttpOnly');

    const stored = (
      await getPool().query(
        `SELECT token_hash, csrf_hash, status, expires_at
           FROM human_sessions WHERE token_hash = $1`,
        [hashApiKey(session.sessionToken)],
      )
    ).rows[0];
    expect(stored).toBeDefined();
    expect(stored.status).toBe('active');
    expect(stored.token_hash).toBe(hashApiKey(session.sessionToken));
    expect(stored.csrf_hash).toBe(hashApiKey(session.csrfToken));
    expect(JSON.stringify(stored)).not.toContain(session.sessionToken);
    expect(JSON.stringify(stored)).not.toContain(session.csrfToken);
    expect(new Date(stored.expires_at).getTime()).toBeGreaterThan(Date.now());
  });

  it.each([
    ['production HTTP local', 'http://localhost:5173', 'false', false],
    ['HTTPS proxy', 'https://collab.example.com', 'true', true],
  ])('%s 按显式部署契约设置 Secure Cookie', async (_label, publicOrigin, secure, expectedSecure) => {
    await withEnvironment({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://collab:secret@postgres:5432/collab',
      PUBLIC_ORIGIN: publicOrigin,
      SESSION_COOKIE_SECURE: secure,
      TRUST_PROXY_HOPS: '1',
      BOOTSTRAP_TOKEN: 'bootstrap-token-at-least-thirty-two-characters',
      IDEMPOTENCY_ENCRYPTION_KEY: '33'.repeat(32),
      SEED: 'false',
    }, async () => {
      const session = await createBrowserSession();
      for (const cookie of session.setCookies) {
        if (expectedSecure) expect(cookie).toContain('Secure');
        else expect(cookie).not.toContain('Secure');
      }
    });
  });

  it('登录幂等重放复用同一会话，持久化快照不包含明文 token', async () => {
    const idempotencyKey = 'browser-session-login-replay';
    const first = await request(app)
      .post('/api/v1/sessions')
      .set('Idempotency-Key', idempotencyKey)
      .send({ apiKey: 'dev-key' });
    const replay = await request(app)
      .post('/api/v1/sessions')
      .set('Idempotency-Key', idempotencyKey)
      .send({ apiKey: 'dev-key' });

    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    const firstSession = cookieToken(findCookie(getSetCookies(first), 'macs_session'));
    const replaySession = cookieToken(findCookie(getSetCookies(replay), 'macs_session'));
    expect(replaySession).toBe(firstSession);
    expect(replay.body.csrfToken).toBe(first.body.csrfToken);

    const sessions = (
      await getPool().query(
        `SELECT count(*)::int AS n FROM human_sessions WHERE token_hash = $1`,
        [hashApiKey(firstSession)],
      )
    ).rows[0].n;
    expect(sessions).toBe(1);

    const record = (
      await getPool().query(
        `SELECT response_snapshot, response_secret_ciphertext
           FROM idempotency_records
          WHERE subject_key = $1 AND scope = 'session:create' AND idempotency_key = $2`,
        [`api-key:${hashApiKey('dev-key')}`, idempotencyKey],
      )
    ).rows[0];
    expect(record.response_snapshot.sessionToken).toBeNull();
    expect(record.response_snapshot.csrfToken).toBeNull();
    expect(record.response_secret_ciphertext).toBeTypeOf('string');
    expect(JSON.stringify(record)).not.toContain(firstSession);
    expect(JSON.stringify(record)).not.toContain(first.body.csrfToken);
  });

  it('只读请求接受 HttpOnly Session Cookie，写请求必须提供匹配的 CSRF token', async () => {
    const session = await createBrowserSession();
    const cookies = `${session.sessionCookie}; ${session.csrfCookie}`;

    const me = await request(app).get('/api/v1/accounts/me').set('Cookie', cookies);
    expect(me.status).toBe(200);
    expect(me.body.displayName).toBe('demo-owner');
    expect(me.body.currentAgentId).toBeNull();

    const missing = await request(app)
      .post('/api/v1/projects')
      .set('Cookie', cookies)
      .send({ name: 'csrf-missing-project' });
    expect(missing.status).toBe(403);
    expect(missing.body.code).toBe('FORBIDDEN');

    const invalid = await request(app)
      .post('/api/v1/projects')
      .set('Cookie', cookies)
      .set('X-CSRF-Token', 'invalid-csrf-token')
      .send({ name: 'csrf-invalid-project' });
    expect(invalid.status).toBe(403);
    expect(invalid.body.code).toBe('FORBIDDEN');

    const accepted = await request(app)
      .post('/api/v1/projects')
      .set('Cookie', cookies)
      .set('X-CSRF-Token', session.csrfToken)
      .send({ name: 'csrf-valid-project' });
    expect(accepted.status).toBe(201);

    const forbiddenProjects = (
      await getPool().query(
        `SELECT count(*)::int AS n FROM projects
          WHERE name IN ('csrf-missing-project', 'csrf-invalid-project')`,
      )
    ).rows[0].n;
    expect(forbiddenProjects).toBe(0);
  });

  it('logout 撤销服务端会话、清理 Cookie，旧 Cookie 不能再次鉴权', async () => {
    const session = await createBrowserSession();
    const cookies = `${session.sessionCookie}; ${session.csrfCookie}`;
    const logout = await request(app)
      .delete('/api/v1/sessions/current')
      .set('Cookie', cookies)
      .set('X-CSRF-Token', session.csrfToken);

    expect(logout.status).toBe(200);
    expect(logout.body.status).toBe('revoked');
    const cleared = getSetCookies(logout);
    expect(findCookie(cleared, 'macs_session')).toContain('Max-Age=0');
    expect(findCookie(cleared, 'macs_csrf')).toContain('Max-Age=0');

    const stored = (
      await getPool().query(
        `SELECT status, revoked_at FROM human_sessions WHERE token_hash = $1`,
        [hashApiKey(session.sessionToken)],
      )
    ).rows[0];
    expect(stored.status).toBe('revoked');
    expect(stored.revoked_at).not.toBeNull();

    const replay = await request(app).get('/api/v1/accounts/me').set('Cookie', cookies);
    expect(replay.status).toBe(401);
    expect(replay.body.code).toBe('UNAUTHORIZED');
  });

  it('Agent-bound API Key 不能创建浏览器会话', async () => {
    const agent = await createTrustedAgent('browser-session-agent', 'developer');
    const denied = await request(app).post('/api/v1/sessions').send({ apiKey: agent.key.rawKey });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('FORBIDDEN');

    const count = (
      await getPool().query(
        `SELECT count(*)::int AS n FROM human_sessions WHERE api_key_id = $1`,
        [agent.key.id],
      )
    ).rows[0].n;
    expect(count).toBe(0);
  });

  it.each([
    ['已过期', `UPDATE human_sessions SET expires_at = now() - interval '1 second' WHERE token_hash = $1`],
    ['已撤销', `UPDATE human_sessions SET status = 'revoked', revoked_at = now() WHERE token_hash = $1`],
  ])('%s的会话不能继续鉴权', async (_label, invalidateSql) => {
    const session = await createBrowserSession();
    await getPool().query(invalidateSql, [hashApiKey(session.sessionToken)]);

    const denied = await request(app).get('/api/v1/accounts/me').set('Cookie', session.sessionCookie);
    expect(denied.status).toBe(401);
    expect(denied.body.code).toBe('UNAUTHORIZED');
  });
});

describe('可信 Agent Identity 与 RBAC', () => {
  it('显式创建并绑定 Key；Header 无法切换为另一 Identity，Agent 也不能派生凭证', async () => {
    const developer = await createTrustedAgent('trusted-dev', 'developer');
    const reviewer = await createTrustedAgent('trusted-reviewer', 'reviewer');
    const me = await request(app)
      .get('/api/v1/accounts/me')
      .set(developer.auth)
      .set('X-Agent-Name', 'trusted-reviewer')
      .set('X-Agent-Role', 'reviewer');
    expect(me.status).toBe(200);
    expect(me.body.currentAgentId).toBe(developer.identity.id);
    expect(me.body.currentAgentRole).toBe('developer');
    expect(me.body.currentAgentId).not.toBe(reviewer.identity.id);

    const escalation = await request(app)
      .post('/api/v1/agent-identities')
      .set(developer.auth)
      .send({ name: 'forged-admin', role: 'coordinator' });
    expect(escalation.status).toBe(403);
  });

  it('活跃身份名称在账户内并发唯一', async () => {
    const attempts = await Promise.all(
      Array.from({ length: 20 }, () =>
        request(app).post('/api/v1/agent-identities').set(DEV_AUTH).send({ name: 'Concurrent-Agent', role: 'developer' })),
    );
    expect(attempts.filter((r) => r.status === 201)).toHaveLength(1);
    expect(attempts.filter((r) => r.status === 409)).toHaveLength(19);
    const count = (
      await getPool().query(
        `SELECT count(*)::int AS n FROM agent_identities
         WHERE account_id = (SELECT id FROM accounts WHERE display_name = 'demo-owner')
           AND normalized_name = 'concurrent-agent' AND status = 'active'`,
      )
    ).rows[0].n;
    expect(count).toBe(1);
  });

  it('developer/reviewer/tester 能力矩阵相互隔离并在关键命令强制', async () => {
    const developer = await createTrustedAgent('matrix-dev', 'developer');
    const reviewer = await createTrustedAgent('matrix-reviewer', 'reviewer');
    const tester = await createTrustedAgent('matrix-tester', 'tester');
    const architect = await createTrustedAgent('matrix-architect', 'architect');

    const contract = await request(app).post('/api/v1/contracts').set(architect.auth).send({
      projectId, contractType: 'api', name: 'RBAC contract', schemaJson: {},
    });
    expect(contract.status).toBe(201);
    const forbiddenContract = await request(app).post('/api/v1/contracts').set(reviewer.auth).send({
      projectId, contractType: 'api', name: 'forbidden contract', schemaJson: {},
    });
    expect(forbiddenContract.status).toBe(403);

    const invalidFeatureId = '00000000-0000-0000-0000-000000000001';
    const forbiddenTask = await request(app).post('/api/v1/tasks').set(reviewer.auth).send({
      projectId, title: 'forbidden task', goal: 'x', boundary: { inScope: ['x'], outOfScope: ['y'] },
      completionCriteria: ['done'], impactAreas: [{ areaType: 'api', areaKey: 'x', changeType: 'create' }],
      featureIds: [invalidFeatureId],
    });
    expect(forbiddenTask.status).toBe(403);

    const authOf = (agent: TrustedAgent): AuthContext => ({
      accountId: agent.identity.accountId, accountName: 'demo-owner', apiKeyId: agent.key.id,
      scopes: [], projectIds: [projectId], agentId: agent.identity.id, agentName: '', agentRole: agent.identity.role,
      runnerId: null, runnerName: null, authMethod: 'api_key',
    });
    await expect(assertProjectCapability(getPool(), authOf(developer), projectId, 'review:create')).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(assertProjectCapability(getPool(), authOf(reviewer), projectId, 'review:create')).resolves.toBeUndefined();
    await expect(assertProjectCapability(getPool(), authOf(tester), projectId, 'test_run:create')).resolves.toBeUndefined();

    const listed = await request(app).get(`/api/v1/projects/${projectId}/agent-roles`).set(DEV_AUTH);
    expect(listed.status).toBe(200);
    expect(listed.body.items.some((item: { agentId: string; role: string }) =>
      item.agentId === tester.identity.id && item.role === 'tester')).toBe(true);
  });

  it('analyst 与 architect 只能修改各自负责的上游事实，且必须遵守阶段门禁', async () => {
    const analyst = await createTrustedAgent('matrix-analyst', 'analyst');
    const architect = await createTrustedAgent('upstream-architect', 'architect');
    const developer = await createTrustedAgent('upstream-developer', 'developer');
    const stageReviewer = await createTrustedAgent('upstream-reviewer', 'reviewer');
    const requirement = await request(app).post('/api/v1/requirements').set(analyst.auth).send({
      projectId, title: 'RBAC requirement', markdown: '# requirement', structuredJson: { goal: 'scope roles' },
    });
    expect(requirement.status).toBe(201);

    const forbiddenRequirement = await request(app).post('/api/v1/requirements').set(architect.auth).send({
      projectId, title: 'forbidden requirement', markdown: '# forbidden',
    });
    expect(forbiddenRequirement.status).toBe(403);

    const prematureFeature = await request(app).post('/api/v1/features').set(analyst.auth).send({
      projectId, title: 'RBAC feature', requirementIds: [requirement.body.id],
    });
    expect(prematureFeature.status).toBe(409);
    expect(prematureFeature.body.code).toBe('REQUIREMENT_ANALYSIS_NOT_APPROVED');

    const retiredSubmission = await request(app)
      .post(`/api/v1/requirements/${requirement.body.id}/submit-review`)
      .set(analyst.auth);
    expect(retiredSubmission.status).toBe(404);

    const unclaimedSubmission = await request(app)
      .post(`/api/v1/requirements/${requirement.body.id}/stages/analysis/submit-review`)
      .set(analyst.auth)
      .send({});
    expect(unclaimedSubmission.status).toBe(403);

    const claimedAnalysis = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(analyst.auth)
      .send({ projectId, workTypes: ['analysis'], targetId: requirement.body.id });
    expect(claimedAnalysis.status).toBe(200);
    const requirementSubmitted = await request(app)
      .post(`/api/v1/requirements/${requirement.body.id}/stages/analysis/submit-review`)
      .set(analyst.auth)
      .send({});
    expect(requirementSubmitted.status).toBe(201);
    const reviewerActor = { accountId: stageReviewer.identity.accountId, auth: stageReviewer.auth };
    const claimedReview = await request(app)
      .post('/api/v1/agent/work-queue/claim-next')
      .set(stageReviewer.auth)
      .send({ projectId, workTypes: ['review'], targetId: requirement.body.id });
    expect(claimedReview.status).toBe(200);
    expect(claimedReview.body.item.extra.reviewRoundId).toBe(requirementSubmitted.body.reviewRound.id);
    await submitReviewDecision(app, reviewerActor, requirementSubmitted.body.reviewRound.id);
    const reviewReceipt = await request(app)
      .post(`/api/v1/agent/work-queue/assignments/${claimedReview.body.claim.assignmentId}/complete`)
      .set(stageReviewer.auth);
    expect(reviewReceipt.status).toBe(200);

    const feature = await request(app).post('/api/v1/features').set(analyst.auth).send({
      projectId, title: 'RBAC feature', requirementIds: [requirement.body.id],
    });
    expect(feature.status).toBe(201);

    const design = await request(app).post('/api/v1/design-docs').set(architect.auth).send({
      projectId, title: 'RBAC design', markdown: '# design', featureIds: [feature.body.id],
    });
    expect(design.status).toBe(201);

    const forbiddenDesign = await request(app).post('/api/v1/design-docs').set(developer.auth).send({
      projectId, title: 'forbidden design', markdown: '# forbidden', featureIds: [feature.body.id],
    });
    expect(forbiddenDesign.status).toBe(403);
  });

  it('绑定 Agent 不继承账户 Owner 的项目治理权限', async () => {
    const developer = await createTrustedAgent('non-governance-dev', 'developer');
    const denied = await request(app)
      .post(`/api/v1/projects/${projectId}/agent-roles`)
      .set(developer.auth)
      .send({ agentId: developer.identity.id, role: 'coordinator' });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe('FORBIDDEN');
    expect(denied.body.message).toContain('机器 Principal');
  });
});

describe('项目与成员与仓库', () => {
  it('API Key 项目白名单同时约束项目列表和对象读取', async () => {
    const first = await request(app).post('/api/v1/projects').set(DEV_AUTH).send({ name: 'allowlist-a' });
    const second = await request(app).post('/api/v1/projects').set(DEV_AUTH).send({ name: 'allowlist-b' });
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    const scoped = await request(app)
      .post('/api/v1/api-keys')
      .set(DEV_AUTH)
      .send({
        name: 'allowlist-a-reader',
        scopes: ['project:read'],
        projectIds: [first.body.id],
        expiresAt: futureExpiry(),
      });
    expect(scoped.status).toBe(201);
    expect(scoped.body.projectIds).toEqual([first.body.id]);
    const auth = { Authorization: `Bearer ${scoped.body.rawKey}` };

    const listed = await request(app).get('/api/v1/projects').set(auth);
    expect(listed.status).toBe(200);
    expect(listed.body.items.map((project: { id: string }) => project.id)).toEqual([first.body.id]);
    expect((await request(app).get(`/api/v1/projects/${first.body.id}/members`).set(auth)).status).toBe(200);
    const denied = await request(app).get(`/api/v1/projects/${second.body.id}/members`).set(auth);
    expect(denied.status).toBe(403);
    expect(denied.body.message).toContain('API Key');
  });

  it('GET 端点强制对应资源的 read scope', async () => {
    const projectOnly = await request(app)
      .post('/api/v1/api-keys')
      .set(DEV_AUTH)
      .send({
        name: 'project-only-reader',
        scopes: ['project:read'],
        projectIds: [projectId],
        expiresAt: futureExpiry(),
      });
    const denied = await request(app)
      .get('/api/v1/requirements')
      .query({ projectId })
      .set('Authorization', `Bearer ${projectOnly.body.rawKey}`);
    expect(denied.status).toBe(403);
    expect(denied.body.details.required).toBe('requirement:read');

    const requirementReader = await request(app)
      .post('/api/v1/api-keys')
      .set(DEV_AUTH)
      .send({
        name: 'requirement-reader',
        scopes: ['requirement:read'],
        projectIds: [projectId],
        expiresAt: futureExpiry(),
      });
    const allowed = await request(app)
      .get('/api/v1/requirements')
      .query({ projectId })
      .set('Authorization', `Bearer ${requirementReader.body.rawKey}`);
    expect(allowed.status).toBe(200);
  });

  it('创建项目 → 创建者是 owner → 添加成员 → 关联仓库', async () => {
    const project = await request(app).post('/api/v1/projects').set(DEV_AUTH).send({ name: 'proj-x' });
    expect(project.status).toBe(201);
    const projectId = project.body.id;

    const bob = await request(app).post('/api/v1/accounts').send({ displayName: 'bob' });
    const bootstrapBobKey = bob.body.apiKey.rawKey;

    // 非成员无法读成员列表
    const outsider = await request(app)
      .get(`/api/v1/projects/${projectId}/members`)
      .set('Authorization', `Bearer ${bootstrapBobKey}`);
    expect(outsider.status).toBe(403);

    const added = await request(app)
      .post(`/api/v1/projects/${projectId}/members`)
      .set(DEV_AUTH)
      .send({ accountId: bob.body.account.id, role: 'developer' });
    expect(added.status).toBe(201);

    const scopedBobKey = await request(app)
      .post('/api/v1/api-keys')
      .set('Authorization', `Bearer ${bootstrapBobKey}`)
      .send({
        name: 'bob-proj-x',
        scopes: ['repository:create'],
        projectIds: [projectId],
        expiresAt: futureExpiry(),
      });
    expect(scopedBobKey.status).toBe(201);
    const bobKey = scopedBobKey.body.rawKey;

    // developer(write) 可以关联仓库，viewer 不行
    const repo = await request(app)
      .post('/api/v1/repositories')
      .set('Authorization', `Bearer ${bobKey}`)
      .send({ projectId, name: 'svc-a', gitUrl: 'https://git.example.local/x/svc-a.git' });
    expect(repo.status).toBe(201);
    expect(repo.body.gitVerificationStatus).toBe('unverified');
    expect(repo.body.gitVerifierConfig).toMatchObject({
      transportPolicy: 'https_allowlist',
      verifierVersion: 'git-cli-v2',
    });

    const repos = await request(app)
      .get('/api/v1/repositories')
      .query({ projectId })
      .set(DEV_AUTH);
    expect(repos.status).toBe(200);
    expect(repos.body.total).toBe(1);
  });

  it('创建项目支持幂等重放', async () => {
    const key = 'idem-proj-1';
    const first = await request(app)
      .post('/api/v1/projects')
      .set(DEV_AUTH)
      .set('Idempotency-Key', key)
      .send({ name: 'idem-proj' });
    const second = await request(app)
      .post('/api/v1/projects')
      .set(DEV_AUTH)
      .set('Idempotency-Key', key)
      .send({ name: 'idem-proj' });
    expect(second.status).toBe(201);
    expect(second.body.id).toBe(first.body.id);

    // 同 key 不同请求体 → 409
    const conflict = await request(app)
      .post('/api/v1/projects')
      .set(DEV_AUTH)
      .set('Idempotency-Key', key)
      .send({ name: 'different' });
    expect(conflict.status).toBe(409);
    expect(conflict.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('api-key 创建的幂等快照不落 rawKey：首次下发一次，重放返回 rawKey=null', async () => {
    const idem = 'idem-key-raw-1';
    const expiresAt = futureExpiry();
    const first = await request(app)
      .post('/api/v1/api-keys')
      .set(DEV_AUTH)
      .set('Idempotency-Key', idem)
      .send({ name: 'raw-once', scopes: ['requirement:read'], projectIds: [projectId], expiresAt });
    expect(first.status).toBe(201);
    expect(typeof first.body.rawKey).toBe('string');
    expect(first.body.rawKey.length).toBeGreaterThan(10);

    // 重放：同 id，但 rawKey 不再下发
    const replay = await request(app)
      .post('/api/v1/api-keys')
      .set(DEV_AUTH)
      .set('Idempotency-Key', idem)
      .send({ name: 'raw-once', scopes: ['requirement:read'], projectIds: [projectId], expiresAt });
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(first.body.id);
    expect(replay.body.rawKey).toBeNull();

    // 快照存库也必须是脱敏后的（明文 key 不得在 idempotency_records 里躺 24h）
    const snapshot = (
      await getPool().query(
        `SELECT response_snapshot FROM idempotency_records WHERE scope = 'api-key:create' AND idempotency_key = $1`,
        [idem],
      )
    ).rows[0];
    expect(snapshot.response_snapshot.rawKey).toBeNull();
    expect(JSON.stringify(snapshot.response_snapshot)).not.toContain(first.body.rawKey);
  });

  it('参数校验失败返回 400 结构化错误', async () => {
    const res = await request(app).post('/api/v1/projects').set(DEV_AUTH).send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(res.body.details.issues.length).toBeGreaterThan(0);
  });
});
