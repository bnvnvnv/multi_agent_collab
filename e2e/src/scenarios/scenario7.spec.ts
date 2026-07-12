/** 场景 7：幂等创建（03_E2E_SCENARIOS §7）——同 Idempotency-Key 重试不重复创建。 */
import { describe, it, expect } from 'vitest';
import { newProject, call, ok, uid, timeline } from '../api.js';

describe('场景 7：幂等创建', () => {
  it('相同 Idempotency-Key 重试返回同一需求，不重复创建，Timeline 不重复', async () => {
    const ctx = await newProject('s7');
    const key = `abc-${uid()}`;
    const body = {
      projectId: ctx.projectId,
      title: '幂等创建的需求',
      markdown: '# 幂等创建的需求\n验收标准…',
    };

    // 1. 首次创建
    const first = ok(
      await call('POST', '/requirements', { actor: ctx.analyst, body, headers: { 'idempotency-key': key } }),
      201, '首次创建',
    );

    // 2-3. 模拟网络超时后用相同 key 重试 → 返回同一需求
    const retry = ok(
      await call('POST', '/requirements', { actor: ctx.analyst, body, headers: { 'idempotency-key': key } }),
      201, '幂等重试',
    );
    expect(retry.id).toBe(first.id);

    // 期望：不重复创建
    const list = ok(await call('GET', `/requirements?projectId=${ctx.projectId}`, { actor: ctx.analyst }));
    const sameTitle = list.items.filter((r: any) => r.title === '幂等创建的需求');
    expect(sameTitle).toHaveLength(1);

    // 期望：Timeline 不重复产生关键业务事件
    const tl = await timeline(ctx, { targetType: 'requirement', targetId: first.id });
    const createdEvents = tl.items.filter((e: any) => e.eventType === 'requirement.created');
    expect(createdEvents).toHaveLength(1);

    // 护栏：同 key 不同请求体 → 409 IDEMPOTENCY_KEY_REUSED
    const misuse = await call('POST', '/requirements', {
      actor: ctx.analyst,
      body: { ...body, title: '不同的请求体' },
      headers: { 'idempotency-key': key },
    });
    expect(misuse.status).toBe(409);
    expect(misuse.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });
});
