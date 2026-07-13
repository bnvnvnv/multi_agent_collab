/** 场景 9：人类多人实时协作（03_E2E_SCENARIOS §9）——双 SSE 流：在线互见、文档更新、位置同步。 */
import { describe, it, expect, afterAll } from 'vitest';
import {
  newProject, call, ok, BASE_URL, openStream, SseStream,
  createRequirement, approveRequirement, createFeature, createDesignDoc,
} from '../api.js';

const openStreams: SseStream[] = [];
afterAll(() => {
  for (const s of openStreams) s.close();
});

describe('场景 9：人类多人实时协作', () => {
  it('在线列表互见、A 保存文档 B 收到更新、A 拖拽节点 B 2 秒内同步、stream token 一次性', async () => {
    // 1. 用户 A、用户 B 打开同一需求画布
    const ctx = await newProject('s9');
    const userA = ctx.owner;
    const userB = ctx.humanReviewer;
    const requirement = await createRequirement(ctx, '实时协作需求');
    await approveRequirement(ctx, requirement.id);
    const feature = await createFeature(ctx, [requirement.id], '协作功能点');
    const design = await createDesignDoc(ctx, [feature.id], '协作设计文档');
    const canvas = ok(
      await call('GET', `/canvas?projectId=${ctx.projectId}&requirementId=${requirement.id}`, { actor: userA }),
      200, '打开画布',
    );
    expect(canvas.nodes.some((node: any) => node.entityType === 'feature')).toBe(false);
    const someNode = canvas.nodes.find(
      (node: any) => node.entityType === 'requirement_design_phase' && node.entityId === requirement.id,
    );
    expect(someNode).toBeTruthy();

    // SSE 订阅使用一次性短时 stream token，凭证不出现在 URL 中
    const tokenRes = ok(
      await call('POST', '/events/stream-token', { actor: userA, body: { projectId: ctx.projectId } }),
      201, '签发 stream token',
    );
    expect(tokenRes.token).toMatch(/^st_/);
    expect(tokenRes.token).not.toContain(userA.apiKey);
    expect(tokenRes.streamUrl).not.toContain(userA.apiKey);
    const streamA = await SseStream.open(`${BASE_URL}/events/stream?token=${tokenRes.token}`);
    openStreams.push(streamA);

    const { stream: streamB } = await openStream(userB, ctx.projectId);
    openStreams.push(streamB);

    // 2. 在线用户列表互相可见：A 收到 B 的上线转换；B 的初始快照已包含先上线的 A。
    // 同一身份打开第二个标签页不会重复产生 agent.online，避免在线状态闪烁。
    await streamA.waitFor(
      (e) => e.event === 'agent.online' && e.data?.accountId === userB.accountId,
    );
    await streamB.waitFor(
      (e) => e.event === 'presence.snapshot'
        && Array.isArray(e.data?.agents)
        && e.data.agents.some((agent: any) => agent.accountId === userA.accountId),
    );

    // 3-6. A 编辑并保存设计文档 → B 收到文档更新（版本更新）
    const saved = ok(
      await call('PATCH', `/design-docs/${design.id}`, {
        actor: userA,
        body: { expectedVersion: design.version, markdown: '# 协作设计文档\n\nA 修改后的内容' },
      }),
      200, 'A 保存文档',
    );
    expect(saved.version).toBe(design.version + 1);
    const updateEvent = await streamB.waitFor(
      (e) => e.event === 'design.updated' && e.data?.targetId === design.id,
    );
    expect(updateEvent.data.projectId).toBe(ctx.projectId);

    // 7-8. A 拖拽节点到新位置 → B 在 2 秒内收到 canvas.node.moved（last-write-wins）
    const movedAt = Date.now();
    ok(
      await call('PATCH', `/canvas/nodes/${someNode.id}`, { actor: userA, body: { x: 888, y: 666 } }),
      200, 'A 拖拽节点',
    );
    const moveEvent = await streamB.waitFor(
      (e) => e.event === 'canvas.node.moved' && e.data?.nodeId === someNode.id,
      2000,
    );
    const latency = Date.now() - movedAt;
    expect(latency).toBeLessThanOrEqual(2000);
    expect(moveEvent.data.position).toEqual({ x: 888, y: 666 });
    expect(moveEvent.data.movedBy.accountId).toBe(userA.accountId);

    // B 端读取画布，位置已同步（last-write-wins 落库）
    const canvasForB = ok(
      await call(
        'GET',
        `/canvas?projectId=${ctx.projectId}&canvasViewId=${canvas.canvasViewId}`,
        { actor: userB },
      ),
    );
    const movedNode = canvasForB.nodes.find((n: any) => n.id === someNode.id);
    expect(movedNode.position).toEqual({ x: 888, y: 666 });

    // 期望：stream token 一次性——重放已消费的 token 被拒绝（401）
    const replay = await fetch(`${BASE_URL}/events/stream?token=${tokenRes.token}`, {
      headers: { accept: 'text/event-stream' },
    });
    expect(replay.status).toBe(401);
    await replay.text();
  });
});
