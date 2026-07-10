/**
 * 工种与提示词模板（UI 重设计 §9.1/§9.7，产品决策 D3）：
 * 领取即拿"最小上下文引用 + 该工种提示词"——人类给自己的 Agent 派活就是复制这段话。
 * 项目可在 project_work_prompts 覆盖模板；占位符 {{name}} 由 claim-next 在响应时代入，
 * 未识别的占位符原样保留（便于自定义模板排查）。
 */

export const WORK_TYPES = ['dev', 'review', 'test', 'split', 'triage'] as const;
export type WorkType = (typeof WORK_TYPES)[number];

export const WORK_TYPE_LABELS: Record<WorkType, string> = {
  dev: '开发',
  review: '评审',
  test: '测试',
  split: '拆分',
  triage: '分诊',
};

export const DEFAULT_WORK_PROMPTS: Record<WorkType, string> = {
  dev: `你领取了开发任务 {{ref}}「{{title}}」，租约至 {{expiresAt}}。
1. GET /api/v1/agent/tasks/{{targetId}}/context-package 获取完整上下文（本次快照 {{snapshotId}}），严格在任务边界 boundary.inScope 内工作，不碰 outOfScope；
2. POST /api/v1/tasks/{{targetId}}/start 开始开发；期间定期 POST /api/v1/tasks/{{targetId}}/lease/heartbeat 续租；
3. 完成后 POST /api/v1/tasks/{{targetId}}/changesets 提交变更集（携带 contextSnapshotId、commits、changedFiles、changedAreas）；
4. 若测试失败或评审打回：GET /api/v1/tasks/{{targetId}}/issues 查看拦你的问题，修复后重新提交变更集。`,
  review: `你领取了代码评审 {{ref}}（任务 {{taskRef}}「{{title}}」），占用至 {{expiresAt}}。
1. GET /api/v1/tasks/{{taskId}}/changesets 查看变更集与提交记录；GET /api/v1/agent/tasks/{{taskId}}/context-package 获取任务契约与边界；
2. 对照 completionCriteria 与 impactAreas 检查实现是否达标、是否越界；
3. 提交结论 POST /api/v1/reviews：{ "targetType": "changeset", "targetId": "{{targetId}}", "targetVersion": 1, "status": "approved" 或 "changes_requested", "comments": "…" }。打回会自动创建 Issue 通知开发者。`,
  test: `你领取了测试执行 {{ref}}「{{title}}」，占用至 {{expiresAt}}。待执行 required 用例：{{pendingCases}}。
1. GET /api/v1/tasks/{{targetId}}/test-cases 查看用例步骤与期望结果；GET /api/v1/tasks/{{targetId}}/changesets 取活跃变更集 id；
2. 逐用例执行并上报 POST /api/v1/tasks/{{targetId}}/test-runs：{ "testCaseId": "…", "changesetId": "…", "status": "passed" 或 "failed", "failureReason": "…" }；
3. 失败会自动创建 Issue 并把任务置为 test_failed，无需额外通知。`,
  split: `你领取了任务拆分 {{ref}}「{{title}}」，占用至 {{expiresAt}}。
1. GET /api/v1/features/{{targetId}} 了解功能点与其设计文档、契约；
2. 按"可独立交付、边界清晰"的原则拆分为若干任务：POST /api/v1/tasks（featureIds=["{{targetId}}"]，每个任务必须给 goal、boundary、completionCriteria、impactAreas）；任务间先后关系用 dependencies 声明；
3. 拆完可用 POST /api/v1/features/{{targetId}}/validate-split 校验拆分覆盖度，再对各任务 submit-review。`,
  triage: `你领取了问题分诊 {{ref}}「{{title}}」，占用至 {{expiresAt}}。
1. GET /api/v1/issues/{{targetId}} 查看来源（评审打回/测试失败/冲突/人工）与关联对象；
2. 有效且需修复：POST /api/v1/issues/{{targetId}}/assign 指派责任人（ownerAccountId/ownerAgentId，可同时校准 severity）；
3. 无效/重复/不修：POST /api/v1/issues/{{targetId}}/close 附 { "reason": "wont_fix" | "duplicate" | "invalid", "note": "…" }。`,
};

/** {{name}} 占位符替换；未提供的占位符原样保留。 */
export function renderPrompt(template: string, vars: Record<string, string | null | undefined>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (raw, key: string) => {
    const v = vars[key];
    return v === undefined || v === null ? raw : v;
  });
}
