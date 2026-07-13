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
  design: '需求设计',
  dev: '代码编写',
  review: '评审',
  test: '测试',
  acceptance: '验收',
  split: '任务拆分',
  triage: '分诊',
};

export const DEFAULT_WORK_PROMPTS: Record<WorkType, string> = {
  analysis: `你领取了需求分析工作 {{ref}}「{{title}}」，assignment={{assignmentId}}，占用至 {{expiresAt}}。
1. GET {{contextRef}} 读取当前需求版本和项目上下文，澄清目标、范围、非目标、用户故事、风险、未决问题与可验证验收标准；
2. PATCH /api/v1/requirements/{{targetId}} 回写 Markdown 与 structuredJson（必须携带 expectedVersion），不要在本阶段预先创建功能点或任务；
3. POST /api/v1/requirements/{{targetId}}/stages/analysis/submit-review 将当前不可变 Revision 提交独立对抗评审；
4. submit-review 成功时执行占用会在同一事务内完成。评审打回时重新领取并修订这个需求分析节点，不新建打回节点；无法继续时 release。`,
  design: `你领取了需求设计工作 {{ref}}「{{title}}」，assignment={{assignmentId}}，占用至 {{expiresAt}}。
1. GET /api/v1/requirements/{{targetId}} 读取已批准的需求分析 Revision；
2. 根据设计产出创建多个 Feature（功能点只是结构化产物，不是主流程节点），并创建或修订 DesignDoc 与 API/Data/Page/Job/Integration Contract；
3. 将 DesignDoc 和 Contract 提交独立评审，批准后显式 freeze；Contract 必须形成 active Baseline；
4. 设计产物完整且全部冻结后 POST /api/v1/requirements/{{targetId}}/stages/design/submit-review；成功时执行占用原子完成。打回后重新领取并只修订原设计节点；无法继续时 release。`,
  dev: `你领取了开发执行工作 {{ref}}「{{title}}」，租约至 {{expiresAt}}。
1. GET /api/v1/agent/tasks/{{targetId}}/context-package 获取完整上下文（本次快照 {{snapshotId}}），严格在任务边界 boundary.inScope 内工作，不碰 outOfScope；
2. POST /api/v1/tasks/{{targetId}}/start 开始开发；期间定期 POST /api/v1/tasks/{{targetId}}/lease/heartbeat 续租；
3. 完成后 POST /api/v1/tasks/{{targetId}}/changesets 提交变更集（携带 contextSnapshotId、repositoryId、branch、headCommitSha、diffSummary、changedAreas；基线、commits、changedFiles 由服务端按仓库受信目标 ref 派生，禁止自报）；
4. 确认 ChangeSet、Git 验证和必要 CI 证据齐备后，直接 POST /api/v1/tasks/{{targetId}}/stages/development/submit-review 提交该任务唯一的“代码编写”节点评审；ChangeSet 只作为此审核的代码证据，不再单独开评审。打回时由新 Agent 重新领取原节点、修复并提交新 ChangeSet；resolve Issue 必须绑定 fixedChangesetId。`,
  review: `你领取了{{targetType}}对抗评审 {{ref}}「{{title}}」，assignment={{assignmentId}}，占用至 {{expiresAt}}。
1. GET {{contextRef}} 读取绑定 Revision 与完整上下文，不得评审其他版本；
2. 对照需求验收标准、设计/契约、任务边界及当前证据检查完整性、一致性与风险；
3. POST /api/v1/reviews：{ "reviewRoundId": "{{reviewRoundId}}", "status": "approved" 或 "changes_requested", "comments": "…" }。不通过只关闭本轮并回到原对象修订，不创建新的流程节点；
4. 评审轮关闭后 POST /api/v1/agent/work-queue/assignments/{{assignmentId}}/complete；无法继续时 POST /api/v1/agent/work-queue/assignments/{{assignmentId}}/release。`,
  test: `你领取了测试工作 {{ref}}「{{title}}」，targetType={{targetType}}，assignmentKind={{assignmentKind}}，assignment={{assignmentId}}，占用至 {{expiresAt}}。
{{instructions}}`,
  acceptance: `你领取了验收工作 {{ref}}「{{title}}」，targetType={{targetType}}，assignmentKind={{assignmentKind}}，assignment={{assignmentId}}，占用至 {{expiresAt}}。
{{instructions}}`,
  split: `你领取了任务拆分工作 {{ref}}「{{title}}」，assignment={{assignmentId}}，占用至 {{expiresAt}}。
1. GET /api/v1/requirements/{{targetId}} 及其 Feature、DesignDoc、Contract 读取已批准的需求设计产物；
2. 按可独立交付且边界清晰的原则 POST /api/v1/tasks 创建若干真实开发任务。每任务必须绑定 requirementIds=["{{targetId}}"] 与所覆盖的 featureIds，并完整声明 goal、boundary、completionCriteria、impactAreas、Contract Baseline 和 dependencies；
3. 确保每个 Feature 至少被一个任务覆盖，验收标准可追溯；不要对每个 Task 再单独开“拆分评审”节点；
4. POST /api/v1/requirements/{{targetId}}/stages/split/submit-review 一次性评审全部任务拆分；成功时执行占用原子完成。打回后重新领取并只修订原拆分节点；无法继续时 release。`,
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
