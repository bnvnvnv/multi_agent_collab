/**
 * 工种与提示词模板（UI 设计系统 §9.1/§9.7，产品决策 D3）：
 * 领取即拿"最小上下文引用 + 该工种提示词"——人类给自己的 Agent 派活就是复制这段话。
 * 项目可在 project_work_prompts 覆盖模板；占位符 {{name}} 由 claim-next 在响应时代入，
 * 未识别的占位符原样保留（便于自定义模板排查）。
 */

export const WORK_TYPES = ['analysis', 'design', 'dev', 'review', 'test', 'acceptance', 'split', 'triage'] as const;
export type WorkType = (typeof WORK_TYPES)[number];

export const WORK_TYPE_LABELS: Record<WorkType, string> = {
  analysis: '需求分析',
  design: '方案设计',
  dev: '开发',
  review: '评审',
  test: '测试',
  acceptance: '完整验收',
  split: '拆分',
  triage: '分诊',
};

export const DEFAULT_WORK_PROMPTS: Record<WorkType, string> = {
  analysis: `你领取了需求/功能点分析工作 {{ref}}「{{title}}」，targetType={{targetType}}，assignment={{assignmentId}}，占用至 {{expiresAt}}。
1. GET {{contextRef}} 读取当前版本和关联上下文，澄清目标、范围、非目标、用户故事、风险、未决问题与可验证验收标准；
2. targetType=requirement 时 PATCH /api/v1/requirements/{{targetId}} 回写 Markdown 与 structuredJson（必须携带 expectedVersion），然后 POST /api/v1/requirements/{{targetId}}/submit-review；
3. targetType=feature 时 PATCH /api/v1/features/{{targetId}} 完成功能点边界（必须携带 expectedVersion），然后 POST /api/v1/features/{{targetId}}/stages/feature/submit-review。评审未通过时仍在原对象修订并开启下一轮，不创建“打回任务”；
4. 当前版本已提交独立对抗评审后 POST /api/v1/agent/work-queue/assignments/{{assignmentId}}/complete；无法继续时 POST /api/v1/agent/work-queue/assignments/{{assignmentId}}/release。`,
  design: `你领取了方案设计工作 {{ref}}「{{title}}」，assignment={{assignmentId}}，占用至 {{expiresAt}}。
1. GET /api/v1/features/{{targetId}} 读取功能点，再读取其所属需求的版本化上下文；
2. 创建或修订 DesignDoc，并为 API/Data/Page/Job/Integration 边界创建结构化 Contract；
3. 分别提交 DesignDoc 与 Contract 评审；等待独立评审批准后显式 freeze DesignDoc/Contract，冻结 Contract 时必须形成 active Baseline；
4. 文档和契约全部冻结后，POST /api/v1/features/{{targetId}}/stages/design/submit-review 提交“方案设计”阶段对抗评审，再完成 assignment={{assignmentId}}；无法继续时主动 release。`,
  dev: `你领取了开发执行工作 {{ref}}「{{title}}」，租约至 {{expiresAt}}。
1. GET /api/v1/agent/tasks/{{targetId}}/context-package 获取完整上下文（本次快照 {{snapshotId}}），严格在任务边界 boundary.inScope 内工作，不碰 outOfScope；
2. POST /api/v1/tasks/{{targetId}}/start 开始开发；期间定期 POST /api/v1/tasks/{{targetId}}/lease/heartbeat 续租；
3. 完成后 POST /api/v1/tasks/{{targetId}}/changesets 提交变更集（携带 contextSnapshotId、repositoryId、branch、headCommitSha、diffSummary、changedAreas；基线、commits、changedFiles 由服务端按仓库受信目标 ref 派生，禁止自报）；
4. 等待 ChangeSet 独立代码评审通过；当关联功能点的全部当前 ChangeSet 均通过后，对其调用 /features/{featureId}/stages/development/submit-review。若测试失败或评审打回，修复并提交新 ChangeSet，resolve Issue 必须绑定 fixedChangesetId。`,
  review: `你领取了{{targetType}}对抗评审 {{ref}}「{{title}}」，assignment={{assignmentId}}，占用至 {{expiresAt}}。
1. GET {{contextRef}} 读取绑定 Revision 与完整上下文，不得评审其他版本；
2. 对照需求验收标准、设计/契约、任务边界及当前证据检查完整性、一致性与风险；
3. POST /api/v1/reviews：{ "reviewRoundId": "{{reviewRoundId}}", "status": "approved" 或 "changes_requested", "comments": "…" }。不通过只关闭本轮并回到原对象修订，不创建新的流程节点；
4. 评审轮关闭后 POST /api/v1/agent/work-queue/assignments/{{assignmentId}}/complete；无法继续时 POST /api/v1/agent/work-queue/assignments/{{assignmentId}}/release。`,
  test: `你领取了测试工作 {{ref}}「{{title}}」，targetType={{targetType}}，assignmentKind={{assignmentKind}}，assignment={{assignmentId}}，占用至 {{expiresAt}}。
{{instructions}}`,
  acceptance: `你领取了完整验收工作 {{ref}}「{{title}}」，targetType={{targetType}}，assignmentKind={{assignmentKind}}，assignment={{assignmentId}}，占用至 {{expiresAt}}。
{{instructions}}`,
  split: `你领取了任务拆分 {{ref}}「{{title}}」，assignment={{assignmentId}}，占用至 {{expiresAt}}。
1. GET /api/v1/features/{{targetId}} 了解功能点与其设计文档、契约；
2. 按"可独立交付、边界清晰"的原则拆分为若干任务：POST /api/v1/tasks（featureIds=["{{targetId}}"]，每个任务必须给 goal、boundary、completionCriteria、impactAreas）；任务间先后关系用 dependencies 声明；
3. 拆完可用 POST /api/v1/features/{{targetId}}/validate-split 校验拆分覆盖度，再对各任务 submit-review；
4. 任务已创建并离开草稿/打回态后 POST /api/v1/agent/work-queue/assignments/{{assignmentId}}/complete；无法继续时 POST /api/v1/agent/work-queue/assignments/{{assignmentId}}/release。`,
  triage: `你领取了问题分诊 {{ref}}「{{title}}」，assignment={{assignmentId}}，占用至 {{expiresAt}}。
1. GET /api/v1/issues/{{targetId}} 查看来源（评审打回/测试失败/冲突/人工）与关联对象；
2. 有效且需修复：POST /api/v1/issues/{{targetId}}/assign 指派责任人（ownerAccountId/ownerAgentId，可同时校准 severity）；
3. 无效/重复/不修属于风险接受：只有项目 maintainer/owner 或 coordinator 可 POST /api/v1/issues/{{targetId}}/close，必须附 { "reason": "wont_fix" | "duplicate" | "invalid", "note": "非空治理理由" }；普通 Agent 不得代替治理角色裁决；
4. Issue 已指派或完成治理裁决后 POST /api/v1/agent/work-queue/assignments/{{assignmentId}}/complete；无法继续时 POST /api/v1/agent/work-queue/assignments/{{assignmentId}}/release。`,
};

/** {{name}} 占位符替换；未提供的占位符原样保留。 */
export function renderPrompt(template: string, vars: Record<string, string | null | undefined>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (raw, key: string) => {
    const v = vars[key];
    return v === undefined || v === null ? raw : v;
  });
}
