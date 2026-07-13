---
name: collab-dev-system
description: 多 Agent 协作开发平台的标准交互协议。当需要在多 Agent 协作开发平台上上传/查询需求、设计、任务，领取任务，提交 commit、测试结果或评审时使用本 skill。
---

# 多 Agent 协作系统 Skill

> 版本：v0.4

## 1. Skill 定位

本 Skill 是本地/线下 Agent 与协作系统交互的标准入口。Agent 必须通过 Skill 查询上下文、创建文档、领取任务、提交 ChangeSet、提交测试和评审结果。

Skill 不是简单 SDK，而是 Agent 的协作协议。

## 2. 附属文件引用链（按需加载）

本 Skill 只保留方法清单与核心协议，细节按需加载以下附属文件，不必一次性全部读入：

- 详细工作流见 `01_AGENT_WORKFLOW_PROTOCOL.md`；
- client 规范（签名、错误码、分页、重试）见 `02_AGENT_API_CLIENT_SPEC.md`；
- 上下文包结构见 `03_AGENT_CONTEXT_PACKAGE_SPEC.md`；
- 角色提示词见 `04_AGENT_ROLE_PROMPTS.md`；
- 护栏见 `05_AGENT_GUARDRAILS.md`。

## 3. 基本配置

配置文件示例见 `config.example.json`。

必须配置：

```json
{
  "baseUrl": "http://localhost:3000/api/v1",
  "apiKey": "YOUR_API_KEY",
  "agentName": "local-dev-agent",
  "agentRole": "developer",
  "agentVersion": "0.2.0"
}
```

`apiKey` 只允许通过 `Authorization: Bearer` 请求头发送，不得出现在 URL、请求体或日志中。

## 4. HTTP 调用形态（不带 SDK 的 Agent 直接调用）

所有方法都是普通 HTTP + JSON 调用，统一形态如下：

- 鉴权：每个请求带 `Authorization: Bearer <API_KEY>` 头；
- 写操作：POST/PATCH + JSON body，`Content-Type: application/json`；
- 创建/提交类操作建议附带 `Idempotency-Key` 头；
- 响应为统一 JSON 结构，列表接口支持 `page`/`pageSize` 参数并返回 `total`。

写操作示例（领取任务）：

```bash
curl -sS -X POST "$BASE_URL/tasks/task_001/claim" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{"leaseMinutes": 120}'
```

读操作示例（拉取上下文包）：

```bash
curl -sS "$BASE_URL/agent/tasks/task_001/context-package" \
  -H "Authorization: Bearer $API_KEY"
```

下表中每个方法都可按上述形态直接换算为 curl 调用：方法对应的 HTTP 端点见"HTTP 端点"列，参数即 JSON body 字段（snake_case 参数对应 body 中的 camelCase 字段）。

## 5. 通用规则

Agent 必须遵守：

1. 接到需求后，先澄清，不要直接开发。
2. 用户确认需求后，调用 `create_requirement`。
3. 需求分析获得当前有效批准后，才允许领取需求设计工作。
4. 编写设计前必须调用 `get_requirement_context`；需求设计获得当前有效批准后，才允许拆分开发任务。
5. 任务必须包含边界、影响范围、依赖和完成标准。
6. 开发前必须调用 `claim_task`，开始开发时调用 `start_task`。
7. 开发前必须调用 `get_context_package`。
8. 不允许修改任务边界外内容，除非创建 Change Request。
9. 提交代码后必须调用 `submit_changeset`。
10. 测试必须绑定 ChangeSet。
11. 评审必须使用 submit-review 返回的 `reviewRoundId`，由轮次绑定不可变 Revision。
12. 测试失败或评审不通过后，必须读取 Issue 并修复。
13. 不允许直接声明或 PATCH 任务完成；独立 reviewer 批准当前有效的 Task acceptance Revision 时，
    服务端必须在同一事务内重算完成门禁并将 Task 置为 `done`。
14. 需求完成必须由系统根据该需求所有 Task 的 `acceptance` 当前有效批准和完整 Completion Gate 汇总。
15. 主流程只能按 `analysis → design → split → development → verification → acceptance` 推进；前三阶段作用于
    Requirement，后三阶段逐 Task 推进。Feature 是 design 的结构化产物，不是阶段节点。
16. 阶段自动化不得只看历史 `latestStatus`；必须同时确认 `isCurrent=true` 且 `effectiveStatus=approved`。
17. 领取任一 Agent 工作项后必须校验其真实 `scopeType + scopeId + stage`；assignment 回执不能互相替代，
    也不能替代阶段评审、独立 reviewer 或 acceptance 批准事务。
18. 阶段放行以领域 evidence 为事实源；`PRIOR_WORK_ASSIGNMENT_ACTIVE` 只阻塞尚在有效租约中的前序占用，
    完成、释放或过期后重新查询队列，不得要求历史 completed 回执。
19. 可复制 prompt 不是职责真源；项目自定义模板遗漏 `{{instructions}}` 时服务端会追加强制步骤，Agent
    无论如何都必须按工作项结构化目标和服务端 Gate 选择命令。
20. 主画布只投影 `analysis → design → split → N × (development → verification → acceptance)`；完整态固定
    为 `3 + 3N` 节点和 `2 + 3N` 条主边。Feature、ChangeSet、TestCase、Review、Issue 和打回都是节点内事实。

## 6. Skill 方法映射表

### 6.0 可信 Agent 身份

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `create_agent_identity(name, role)` | `POST /agent-identities` | 账户 Principal 创建可信 Agent 身份 |
| `list_agent_identities()` | `GET /agent-identities` | 查询当前账户的 Agent 身份 |
| `create_agent_api_key(agent_id, name, scopes, project_ids, expires_at)` | `POST /agent-identities/{agentId}/api-keys` | 签发绑定身份且限定显式项目 allowlist 的最小权限 Key |
| `assign_project_agent_role(project_id, agent_id, role)` | `POST /projects/{projectId}/agent-roles` | 项目管理员分配 Agent 项目角色 |
| `list_project_agent_roles(project_id)` | `GET /projects/{projectId}/agent-roles` | 核对项目 Agent 角色绑定 |

### 6.1 项目和仓库

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `list_projects()` | `GET /projects` | 启动时确认可访问的项目 |
| `create_project(name, description)` | `POST /projects` | 初始化新项目 |
| `list_repositories(project_id)` | `GET /projects/{projectId}/repositories` | 提交 ChangeSet 前确认 repository_id |
| `create_repository(project_id, name, git_url, default_branch)` | `POST /projects/{projectId}/repositories` | 登记新代码仓库 |

### 6.2 需求

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `create_requirement(project_id, title, summary, markdown, structured_json, repository_ids)` | `POST /requirements` | 用户确认需求后上传 |
| `get_requirement(requirement_id)` | `GET /requirements/{id}` | 读取单个需求 |
| `list_requirements(project_id, status=None)` | `GET /requirements` | 查询项目需求列表 |
| `update_requirement(requirement_id, version, markdown, structured_json)` | `PATCH /requirements/{id}` | 带 version 更新需求 |
| `get_requirement_context(requirement_id)` | `GET /agent/requirements/{requirementId}/context` | 编写设计前拉取需求完整上下文 |
| `submit_requirement_stage_review(requirement_id, stage, completion_summary=None, checklist=None, evidence_refs=None, structured_evidence=None)` | `POST /requirements/{id}/stages/{stage}/submit-review` | 唯一阶段提交入口；提交 `analysis/design/split` 前必须领取对应执行工作，analysis 禁止附加 body，完成说明先写入 Requirement 新版本 |
| `get_requirement_stage_review_summary(requirement_id, stage)` | `GET /requirements/{id}/stages/{stage}/review-summary` | 查询 Requirement 阶段历史结论与当前有效状态 |
| `get_requirement_stage_gate(requirement_id, stage)` | `GET /requirements/{id}/stages/{stage}/gate` | 领取 design/split 前确认前序当前有效批准；不替代本阶段证据检查 |

### 6.3 功能点

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `create_feature(project_id, requirement_ids, title, summary, markdown, structured_json)` | `POST /features` | 需求设计期间固化版本化功能点产物 |
| `list_features(project_id, requirement_id=None)` | `GET /features` | 查询功能点列表 |
| `get_feature(feature_id)` | `GET /features/{id}` | 读取单个功能点 |
| `update_feature(feature_id, version, markdown, structured_json)` | `PATCH /features/{id}` | 带 version 更新功能点 |

Feature CRUD 用于维护需求设计 Revision 的结构化能力清单及 Task 覆盖关系。Feature 不提交主流程阶段评审，
也不生成主画布节点；旧 Feature stage API 仅保留历史审计 GET，不得写入或作为新流程的放行凭证。

### 6.4 设计和契约

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `create_design_doc(project_id, feature_ids, title, summary, markdown, structured_json)` | `POST /design-docs` | 设计完成后上传 |
| `list_design_docs(project_id, status=None)` | `GET /design-docs` | 查询设计文档列表 |
| `get_design_doc(design_doc_id)` | `GET /design-docs/{id}` | 读取单个设计文档 |
| `update_design_doc(design_doc_id, version, markdown, structured_json)` | `PATCH /design-docs/{id}` | 带 version 更新设计 |
| `submit_design_for_review(design_doc_id)` | `POST /design-docs/{id}/submit-review` | 进入评审并返回绑定当前 Revision 的 Review Round |
| `freeze_design(design_doc_id)` | `POST /design-docs/{id}/freeze` | Design Review Round approved 后冻结设计；不级联 Contract |
| `create_contract(project_id, design_doc_id, contract_type, name, schema_json, markdown)` | `POST /contracts` | 设计中定义 API/Data/Page/Job 契约 |
| `list_contracts(project_id, status=None)` | `GET /contracts` | 查询契约列表 |
| `get_contract(contract_id)` | `GET /contracts/{id}` | 读取单个契约 |
| `get_contract_baseline(contract_baseline_id)` | `GET /contract-baselines/{id}` | 按 Task/Context 中的 Baseline id 读取不可变详情与 contentHash |
| `submit_contract_for_review(contract_id)` | `POST /contracts/{id}/submit-review` | Contract 独立提交评审并返回 Review Round |
| `freeze_contract(contract_id)` | `POST /contracts/{id}/freeze` | Contract 自身 Review Round approved 后创建 active Baseline；返回 baseline 且不增加 version |

### 6.5 任务

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `create_task(project_id, requirement_ids, feature_ids, design_doc_ids, title, goal, boundary, impact_areas, completion_criteria, contract_baseline_ids=None, test_requirements=None)` | `POST /tasks` | `feature_ids` 至少一项且支持多选；Baseline 只传 freeze 返回的 id；split 评审前 `test_requirements` 必须非空 |
| `update_task(task_id, version, ..., feature_ids=None, requirement_ids=None, design_doc_ids=None, contract_links=None)` | `PATCH /tasks/{id}` | 仅 draft/changes_requested；关系参数省略则保留、出现则整体原子替换 |
| `delete_task(task_id, version, idempotency_key=None)` | `DELETE /tasks/{id}` | 乐观锁软删除无 ChangeSet/TestRun/活跃租约的草稿；客户端始终发送幂等键 |
| `get_split_suggestions(design_doc_id, strategy="auto")` | `POST /design-docs/{designId}/suggest-split` | design 当前批准并领取 Requirement split 工作后调用；无结构化 impact/有效 Contract 时以 409 拒绝，不返回占位草案 |
| `get_task_gates(task_id)` | `GET /tasks/{id}/gates` | 查看 claim/completion 的服务端逐项裁决 |
| `submit_workflow_stage_review(scope_type, scope_id, stage, completion_summary=None, checklist=None, evidence_refs=None, structured_evidence=None)` | Requirement/Task stage `submit-review` | 通用入口；校验 scope/stage 组合，并把非 analysis 节点完成材料固化进 Revision |
| `submit_task_stage_review(task_id, stage, completion_summary=None, checklist=None, evidence_refs=None, structured_evidence=None)` | `POST /tasks/{id}/stages/{stage}/submit-review` | 提交 `development/verification/acceptance`；固化领域事实和可选节点完成证据 |
| `get_task_stage_review_summary(task_id, stage)` | `GET /tasks/{id}/stages/{stage}/review-summary` | 查询 Task 阶段历史结论与 `isCurrent/effectiveStatus` |
| `get_task_stage_gate(task_id, stage)` | `GET /tasks/{id}/stages/{stage}/gate` | 进入下一 Task 阶段前查询前序当前有效批准 |
| `add_task_dependency(task_id, depends_on_task_id)` | `POST /tasks/{id}/dependencies` | 声明任务依赖 |
| `list_claimable_tasks(project_id)` | `GET /agent/tasks/claimable?projectId=...` | 开发 Agent 找通过 Claim Gate 的可领取任务 |
| `claim_task(task_id, lease_minutes=120)` | `POST /tasks/{id}/claim` | 领取任务并获得租约 |
| `start_task(task_id)` | `POST /tasks/{id}/start` | 开始开发（claimed → in_progress） |
| `heartbeat_lease(task_id)` | `POST /tasks/{id}/lease/heartbeat` | 长任务每 30 分钟续租，防止租约过期 |
| `release_task(task_id, reason=None)` | `POST /tasks/{id}/release` | 主动放弃任务，任务回 ready |
| `reopen_task(task_id, reason)` | `POST /tasks/{id}/reopen` | 重开已完成任务（done → ready，需重新 claim） |
| `get_task(task_id)` | `GET /tasks/{id}` | 读取任务当前状态和版本 |
| `complete_task(task_id)` | `POST /tasks/{id}/complete` | 旧客户端兼容接口；六阶段主流程不得依赖，Task 已由 acceptance 批准事务原子完成 |
| `get_context_package(task_id)` | `GET /agent/tasks/{taskId}/context-package` | 开发/测试/评审前拉取上下文与 `runnerAttestations` 可信证据链 |
| `get_next_actions(task_id)` | `GET /agent/tasks/{taskId}/next-actions` | 不确定下一步时、以及提交后按打回感知协议轮询 |

#### 6.5.1 Agent 工作池

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `get_work_queue(project_id, work_types=None, readiness=None)` | `GET /agent/work-queue` | 获取服务端派生工作项；必须读取真实 scope、stage、目标和前序 Gate |
| `claim_next_work(project_id, work_types=None, target_id=None, ...)` | `POST /agent/work-queue/claim-next` | 使用队列项返回的 `workType + ref.id` 精确领取，不凭 prompt 猜目标 |
| `claim_review_assignment(project_id, target_id, review_round_id, ...)` | `POST /agent/work-queue/claim-next` | 绑定 Agent reviewer 领取并核对精确 ReviewRound；裁决后必须完成该 assignment 回执 |
| `complete_work_assignment(assignment_id)` | `POST /agent/work-queue/assignments/{id}/complete` | 显式关闭 Review/Triage 等需回执工作；阶段 execution 在 submit-review 成功时原子关闭 |
| `heartbeat_work_assignment(assignment_id, lease_minutes=60)` | `POST /agent/work-queue/assignments/{id}/heartbeat` | 长耗时非开发工作续租；只允许精确持有人，过期后必须重新领取 |
| `release_work_assignment(assignment_id)` | `POST /agent/work-queue/assignments/{id}/release` | 无法继续或种类不符时释放非开发工作占用 |

工作池以当前领域 evidence 和前序当前有效批准决定阶段是否可领取，并用 `PRIOR_WORK_ASSIGNMENT_ACTIVE`
阻止同一阶段被重复占用。assignment 完成、释放或过期后占用解除；服务端不把历史 receipt 作为业务门禁。
预计执行时间可能超过 assignment 剩余 TTL 时，Agent 必须周期性调用 `heartbeat_work_assignment`。
heartbeat 是幂等 workflow command，只延长仍 active 且未过期的本 Principal 占用，不代表完成任何领域动作。

六阶段工作项的业务目标固定如下：

| stage | scope | 执行者提交评审前的职责 |
| --- | --- | --- |
| `analysis` | Requirement | 补齐目标、范围、非目标、约束和验收口径 |
| `design` | Requirement | 产出并冻结 DesignDoc/Contract，固化 Feature 清单 |
| `split` | Requirement | 创建真实 Task，声明多 Feature 覆盖、边界、影响、依赖、完成标准、测试要求和冻结 Baseline |
| `development` | Task | claim/start 后提交当前 ChangeSet/Git/CI 证据，再由本阶段唯一 ReviewRound 完成多轮代码审核 |
| `verification` | Task | 在唯一测试节点内维护多个 TestCase/TestRun，全部 required 当前执行满足门禁 |
| `acceptance` | Task | 重算完整 Completion Gate 并提交验收阶段评审；独立批准时服务端原子完成 Task |

每个阶段的执行 assignment 和对抗评审 assignment 是两份不同占用，但都指向同一真实 scope/stage。
执行者完成产出后提交 ReviewRound，服务端在同一事务关闭 execution assignment；独立 reviewer 给出结论。
打回后原节点重新开放给新的执行 Agent，不能创建返工节点。

非 analysis 阶段的 `submit-review` 可选 body 对应 Python 参数：

| 参数 | API 字段 | 含义 |
| --- | --- | --- |
| `completion_summary` | `completionSummary` | 本轮节点完成情况与打回意见响应摘要，1-20000 字符 |
| `checklist` | `checklist` | 最多 100 项的完成检查清单，单项 1-1000 字符 |
| `evidence_refs` | `evidenceRefs[{type,id,note?}]` | 最多 100 条证据引用；type/id 必须非空，note 可选 |
| `structured_evidence` | `structuredEvidence` | 供 Agent 和评审机器读取的阶段特有 JSON 证据 |

只要任一字段出现，服务端就把整个对象存入不可变 `snapshot.stageSubmission` 并纳入
`evidenceHash`。它是领域事实的补充，不替代 ChangeSet、TestRun、Contract、Completion Gate 等服务端检查。
评审打回后，若底层实现和测试仍当前有效，可以通过变化后的节点完成证据创建新 Revision，无需新建节点或
重跑无关测试。`analysis` 直接绑定原生 Requirement Revision，禁止携带上述 body；必须先
`update_requirement` 把完成说明写入 Markdown/structuredJson 并生成新版本。

### 6.6 开发提交

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `submit_changeset(task_id, context_snapshot_id, repository_id, branch, head_commit_sha, diff_summary, changed_areas=None, override_out_of_scope=False)` | `POST /tasks/{taskId}/changesets` | 提交真实 Git source ref/head；服务端推导基线和 commits/changedFiles，但不创建/返回 ReviewRound；随后提交 Task development 阶段评审 |
| `list_changesets(task_id)` | `GET /tasks/{id}/changesets` | 查询任务的历史 ChangeSet |

### 6.7 测试

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `create_test_case(task_id, title, steps, expected_result, acceptance_criteria_id=None)` | `POST /tasks/{id}/test-cases` | 根据验收标准创建测试用例 |
| `submit_test_run(task_id, test_case_id, changeset_id, status, actual_result, failure_reason=None, reproduce_command=None, logs=None)` | `POST /tasks/{id}/test-runs` | 执行测试后提交结果，必须绑定 ChangeSet |
| `list_test_runs(task_id)` | `GET /tasks/{id}/test-runs` | 查询任务的测试执行记录 |
| `submit_test_evidence(test_run_id, evidence_type, content)` | `POST /test-runs/{id}/evidences` | 为 TestRun 附加日志、截图等证据 |
| `claim_test_environment(task_id, test_case_id, lease_duration=3600, required_snapshot=None, tags=None)` | `POST /test-environments/claim` | 执行测试前租用隔离测试环境（身份由鉴权头识别） |
| `get_environment_credentials(environment_id)` | `GET /test-environments/{id}/credentials` | 租用后一次性获取数据库凭证（每租约周期仅可成功一次，再次调用返回 409 CREDENTIALS_ALREADY_ISSUED） |
| `apply_snapshot(environment_id, snapshot_id, clean_before_apply=True, validate_after_apply=True)` | `POST /test-environments/{envId}/apply-snapshot` | 测试前在环境上应用测试数据快照 |
| `release_test_environment(environment_id, cleanup_data=True, test_result=None)` | `POST /test-environments/{envId}/release` | 测试完成后释放环境（环境相关端点见 `02_architecture/10_TEST_DATA_ENVIRONMENT_DESIGN.md`） |

### 6.8 评审和 Issue

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `get_current_review_round(target_type, target_id, target_stage=None)` | `GET /review-rounds/current` | Requirement analysis 不传 stage，design/split 与 Task 三阶段传 stage；Feature/ChangeSet 已由 Migration 043/044 退役 open round，客户端直接拒绝 |
| `list_reviews(target_type, target_id, page=1, page_size=20, target_stage=None)` | `GET /reviews` | 查询目标评审记录；允许读取迁移前已关闭 Feature/ChangeSet 历史，但不得把它们作为当前放行凭证 |
| `submit_review(review_round_id, status, comments=None, comments_json=None)` | `POST /reviews` | 对绑定 Revision 裁决；绑定 Agent 必须先领精确 review assignment，终态后关闭回执 |
| `create_issue(project_id, task_id, title, description, severity, source)` | `POST /issues` | 测试/评审发现问题时登记 Issue |
| `list_issues(project_id, status=None)` | `GET /issues` | 查询 Issue 列表 |
| `get_issue(issue_id)` | `GET /issues/{id}` | 读取 Issue 详情（打回后必读） |
| `get_open_issues()` | `GET /agent/issues/open` | 拉取当前 Agent 相关的未解决 Issue |
| `resolve_issue(issue_id, resolution, fixed_changeset_id=None, evidence_refs=None)` | `POST /issues/{id}/resolve` | 修复完成后绑定已验证 ChangeSet，或至少一条可信证据引用 |
| `verify_issue(issue_id, passed, evidence_refs, note=None)` | `POST /issues/{id}/verify` | 独立测试 Agent 用执行证据验证修复；passed=false 时服务端置回 open |
| `close_issue(issue_id, reason=None, note=None)` | `POST /issues/{id}/close` | verified 后显式关闭；风险裁决必须同时传枚举 reason 与非空 note |

`evidence_refs` 的单项结构为 `{"type": "test_run", "id": "<uuid>"}`；`type` 仅允许
`git_verification`、`runner_attestation`、`ci_run`、`test_run`、`changeset`。复验至少要有一条
独立执行证据；high/critical Issue 必须使用通过服务端验签的 Runner 执行证据。客户端自报文本、
普通日志或早于本次修复声明的执行结果均不能作为可信复验证据。

### 6.9 变更

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `create_change_request(project_id, title, description, reason, affected_targets)` | `POST /change-requests` | 需要修改冻结对象或任务边界外内容时 |
| `list_change_requests(project_id, status=None)` | `GET /change-requests` | 查询变更请求列表 |
| `get_change_request(change_request_id)` | `GET /change-requests/{id}` | 读取变更请求详情 |
| `analyze_change_request(change_request_id)` | `POST /change-requests/{id}/analyze` | 协调 Agent 分析影响范围 |
| `accept_change_request(change_request_id)` | `POST /change-requests/{id}/accept` | 接受变更，相关文档进入 change_pending |
| `reject_change_request(change_request_id)` | `POST /change-requests/{id}/reject` | 拒绝变更 |
| `implement_change_request(change_request_id)` | `POST /change-requests/{id}/implement` | 变更进入实施 |
| `close_change_request(change_request_id)` | `POST /change-requests/{id}/close` | 变更实施完成后关闭 |

### 6.10 可信 Runner

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `set_project_ci_config(project_id, ci_required)` | `POST /projects/{projectId}/ci-config` | 项目管理员幂等切换 CI 门；开启时自动为既有可信 ChangeSet 补 Job |
| `create_trusted_runner(...)` | `POST /projects/{projectId}/trusted-runners` | Human Owner 注册 Runner、公钥和短期专用 Key |
| `list_trusted_runners(project_id)` | `GET /projects/{projectId}/trusted-runners` | Human Owner 核对 Runner 状态 |
| `revoke_trusted_runner(runner_id)` | `DELETE /trusted-runners/{runnerId}` | Human Owner 撤销 Runner 及全部活动凭证 |
| `claim_runner_job(lease_seconds=300)` | `POST /runner-jobs/claim` | Runner 原子领取不可变 CI/Acceptance Job；204 返回 `None` |
| `heartbeat_runner_job(job_id, lease_seconds=300)` | `POST /runner-jobs/{jobId}/heartbeat` | 长任务续租 |
| `get_runner_job_environment_credentials(job_id, nonce)` | `GET /runner-jobs/{jobId}/environment-credentials` | Acceptance Runner 一次性领取受管环境凭证 |
| `build_runner_attestation_payload(job, *, exit_code, checks, artifact_hashes, ...)` | 本地 helper | 从 claim 绑定构造 exact payload；自动包装 `results`，并要求 `artifactHashes` 为 object |
| `canonicalize_runner_payload(payload)` | 本地 helper | 按服务端规则生成待签名 canonical JSON UTF-8 bytes |
| `build_runner_completion_request(key_id, payload, signer)` | 本地 helper | 调用 `sign(bytes)->64 raw bytes` 适配器并构造标准 Base64 completion body；不接收私钥 |
| `complete_runner_job(job_id, key_id, payload, signature)` | `POST /runner-jobs/{jobId}/complete` | Runner 提交 Ed25519 签名 Attestation |

Runner 必须严格执行 Job 中的 commit/specDigest/environment/expectedChecks，使用 claim 返回的 nonce，
并对 canonical JSON payload 签名。Runner Key 不能调用普通 Human/Agent API；私钥永不上传平台。
关闭再开启 CI 会生成新 `ciPolicyRevision` 和新 Job；Runner 不得缓存或重放旧 Job 的 nonce。

本地 builder 的 `exit_code`、`checks`、`summary/logs/run_url/actual_result/failure_reason` 会放入
payload 的 `results` object，调用方不得再套一层 `results`。`artifact_hashes` 即使为空也必须传 `{}`；
列表、字符串和 `None` 在网络请求前失败。Signer 只能接收 canonical bytes 并返回 Ed25519 原始
64 bytes；helper 不接收、缓存或打印私钥，且不得在日志中输出 nonce/canonical payload。

### 6.11 协调和观测

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `get_conflicts(project_id)` | `GET /graph/projects/{id}/conflicts` | 协调 Agent 检查任务间冲突 |
| `get_timeline(project_id=None, actor_account_id=None, actor_api_key_id=None, from_time=None, to_time=None)` | `GET /timeline` | 追溯项目/某个执行者的操作历史（支持分页） |

## 7. 打回感知协议

Agent 提交 ChangeSet 或调用任一 `submit_*_for_review` 后，不得假定会通过。Task/ChangeSet 可轮询
`get_next_actions`；Requirement/Task 阶段必须轮询相应 stage `review-summary`：

1. 提交后调用 `get_next_actions` 开始轮询；
2. 轮询间隔：建议初始 30 秒，指数退避（30s → 1m → 2m → 4m），上限 5 分钟；
3. 发现 `test_failed` / `review_failed` / `changes_requested` 时：
   - 先调用 `get_issue` / `get_open_issues` 读取关联 Issue；
   - 再读取评审意见（Review 的 comments）；
   - 然后进入修复流程（完整序列见 `01_AGENT_WORKFLOW_PROTOCOL.md` §2.8）；
4. 打回后租约仍然有效（任务回到 in_progress），无需重新 claim；
5. 长时间轮询期间，仍须按租约协议每 30 分钟调用 `heartbeat_lease`。

阶段返回 `changes_requested/rejected` 时，读取该真实 Requirement/Task + stage 关联的 Issue，在原对象上
修复事实并生成新 Revision，再次调用对应 stage `submit-review`。非 analysis 可更换
`completionSummary/checklist/evidenceRefs/structuredEvidence` 证明本节点补充完成；analysis 必须先更新
Requirement 版本。新轮必须由独立 reviewer 审核；不得复用旧 approved，也不得为打回或返工创建新画布节点。

## 8. Agent 工作模式

### 8.1 需求分析 Agent

输入：用户原始需求。  
输出：Requirement `analysis` Revision + ReviewRound。

步骤：

1. 澄清目标、范围、非目标和验收标准；
2. 整理 Markdown；
3. 生成 structured_json；
4. 调用 create_requirement；
5. 精确领取 `workType=analysis`、`assignmentKind=requirement_analysis` 的该 Requirement 执行工作；
6. 分析补充材料先通过 update_requirement 写入当前 Requirement 的 Markdown/structuredJson，生成新版本；
7. submit_requirement_stage_review(requirement_id, "analysis")（不传节点完成证据）并保存 reviewRound.id；
8. 等待独立评审人 submit_review，只有 summary `isCurrent=true/effectiveStatus=approved` 才开放需求设计。

### 8.2 需求设计 Agent

输入：`analysis` 当前批准的 Requirement。
输出：DesignDoc + Contract Baseline + 版本化 Feature 清单 + Requirement `design` ReviewRound。

步骤：

1. 确认 get_requirement_stage_gate(requirement_id, "design").allowed；
2. 精确领取 `workType=design`、`assignmentKind=requirement_design` 的该 Requirement 执行工作；
3. get_requirement_context，读取需求 Revision 与关联仓库；
4. 编写 DesignDoc，定义 API/Data/Page/Job Contract；
5. DesignDoc submit-review → 独立批准 → freeze_design；
6. 每个 Contract submit-review → 独立批准 → freeze_contract 获取活动 Baseline；
7. 在设计中按业务能力 create_feature，明确边界、验收口径与验收标准映射；
8. 所有设计事实齐备后 submit_requirement_stage_review(requirement_id, "design")；
9. 独立 reviewer 批准且摘要仍 current 后，才开放任务拆分。文档自身批准不替代 design 阶段批准。

### 8.3 任务拆分 Agent

输入：`design` 当前批准的 Requirement、Feature 清单和冻结 Contract Baseline。
输出：N 个真实 Task + Requirement `split` ReviewRound。

步骤：

1. 确认 get_requirement_stage_gate(requirement_id, "split").allowed，证明 design 仍 current/approved；
2. 从工作池精确领取 `workType=split`、`assignmentKind=requirement_split` 的 Requirement 执行工作；
3. 读取当前 design snapshot、Feature、冻结 Contract Baseline 和仓库 code map，再请求拆分建议；
4. 若建议返回 `WORKFLOW_STAGE_EVIDENCE_INCOMPLETE`，回原 design 节点补齐结构化 impact/有效 Contract；
5. 创建 Task，用 `feature_ids` 逐一声明一个或多个 Feature 覆盖，并补齐 goal、boundary、ImpactArea、
   dependency、completionCriteria、testRequirements、可写 path 和 Baseline；
6. 每个 TaskContract 生成不可变 Revision，并由唯一 Requirement split Revision 统一固化；
7. 校验所有 Feature 均被 Task 覆盖且没有遗漏/循环依赖；
8. submit_requirement_stage_review(requirement_id, "split")，不得逐 Task 创建契约评审；
9. split 当前批准后，服务端原子将 Task 释放到 `ready` 并首次派生 N 个代码编写分支。Feature 本身不生成
   画布节点；每个 Task 后续只有一个聚合多个 TestCase 的测试节点。

### 8.4 开发 Agent

输入：Task。  
输出：ChangeSet + Task `development` ReviewRound。

步骤：

1. 确认所属 Requirement `split` 仍 current/approved，再 list_claimable_tasks；
2. claim_task(task_id, lease_minutes=120)；
3. get_context_package；
4. start_task；
5. 本地开发（长任务每 30 分钟 heartbeat_lease）；
6. 提交代码；
7. submit_changeset；
8. 等待可信 Git Verification 和 CI（如要求）满足 development Evidence Gate；
9. submit_task_stage_review(task_id, "development")，该 ReviewRound 是当前代码的唯一对抗审核；
10. 独立 reviewer 检出 Revision 固化的 ChangeSet commit 审核。打回时 Issue 留在原开发节点，由新执行
    Agent 领取整改并提交新 ChangeSet；
11. development 摘要仍 current/approved 后，服务端才首次派生该 Task 的测试节点。

### 8.5 测试 Agent

输入：Task + ChangeSet。  
输出：多个 TestCase/TestRun + Task `verification` ReviewRound。

步骤：

1. 确认 get_task_stage_gate(task_id, "verification").allowed，并从工作池领取该 Task 的 verification 工作；
2. get_context_package，按 repositories[].gitUrl + 当前 ChangeSet commit 拉取被测代码；
3. required TestCase 为 0 时先创建首批用例；对当前 ChangeSet 执行全部 required 用例并 submit_test_run；
4. 失败走 Issue 修复/复验闭环；全部 required 最新结果通过后提交当前 Task 的测试阶段；
5. submit_task_stage_review(task_id, "verification")，然后关闭本次执行 assignment；
6. 独立 reviewer 从 review 工作池领取该轮并批准；测试 Agent 不得自审；
7. 确认 verification 摘要 `isCurrent=true/effectiveStatus=approved` 后，服务端才首次派生同一 Task 的验收节点。

### 8.6 评审 Agent

输入：Requirement/Task Stage 或 Design/Contract ReviewRound；无 stage 的 Task 与已关闭 ChangeSet ReviewRound
仅作历史审计，不进入工作池。
输出：Review。

步骤：

1. 读取目标对象的 open ReviewRound，确认真实 targetType/targetId/targetStage 和 revisionId/revisionNumber；
2. 检查绑定的不可变 Revision、契约、边界、evidenceHash 和 contributors；评审 Task development 时必须从
   snapshot 的当前 ChangeSet 拉取指定 commit 代码；
3. submit_review(review_round_id, status, ...)；
4. 不通过时说明原因和修改建议；
5. approved 本身就是 `POST /reviews` 的 Review Round 结论，不存在额外 direct approve 端点。

### 8.7 验收 Agent

输入：单个 Task 及其当前 ChangeSet、测试、评审和治理证据。
输出：Task `acceptance` ReviewRound + 本次验收执行 assignment 回执。

步骤：

1. 确认 get_task_stage_gate(task_id, "acceptance").allowed，领取该 Task 的 acceptance 工作；
2. 核对当前 ChangeSet、可信 Git、Task development 当前批准、required 测试、CI/机器验收、Context Snapshot、依赖、
   Contract Baseline、Issue 和冲突；
3. submit_task_stage_review(task_id, "acceptance", completion_summary=..., checklist=...,
   evidence_refs=..., structured_evidence=...)，成功创建 ReviewRound 后关闭本次执行 assignment；
4. 独立 reviewer 读取绑定 Revision 并 submit_review；验收 Agent 不得自审；
5. reviewer 批准时服务端在同一事务内重算 Completion Gate 并将 Task 置为 `done`；
6. 轮询摘要确认 `isCurrent=true/effectiveStatus=approved`，并确认 Task 已为 `done`。打回时留在同一
   Task 验收节点，重新领取后更换 completionSummary 并补充 checklist/evidenceRefs；若 verification 仍
   current/approved，不创建新测试节点也不重跑无关测试；
7. 同一 Requirement 的全部 Task 都因当前有效验收批准而完成后，服务端汇总 Requirement 完成。

## 9. 禁止行为

Agent 禁止：

- 跳过需求确认直接开发；
- 不读取 Context Package 就开发；
- 修改任务边界外内容但不上报；
- 直接把任务状态改为 done；
- 测试失败后不提交复现信息；
- 对已冻结 Contract 直接修改；
- 覆盖他人版本；
- 忽略 high/critical Issue；
- 测试自己的 ChangeSet，或评审包含自己贡献的 Task development/文档 Revision（服务端返回
  SELF_REVIEW_FORBIDDEN）；
- 在系统外私自决定任务完成。

## 10. 推荐本地实现

Skill 可以实现为：

- Python 包；
- Node.js SDK；
- CLI 工具；
- MCP server；
- 本地 Agent 插件。

最小能力：

```text
client.request(method, path, body)
client.create_requirement(...)
client.get_context_package(...)
client.submit_changeset(...)
client.submit_test_run(...)
client.submit_review(...)
```
