# API 设计说明

> 版本：v0.5

## 1. API 原则

- 统一前缀：`/api/v1`
- 统一 JSON 响应；
- 写操作必须鉴权；
- 创建类接口支持 `Idempotency-Key`；
- 状态流转使用 workflow command；
- CRUD 和 workflow API 分离；
- Agent 使用聚合 Context API；
- 所有关键写操作写入 TimelineEvent；
- 所有创建操作返回 `201`，所有操作定义 `400/401/403/404/409` 错误响应（统一 ErrorResponse，含 code/message/details）；
- 评审结论必须通过 `ReviewRound` 绑定不可变 Revision；
- 任务评审、领取和完成共享服务端 Gate，并可通过查询接口解释失败原因。

## 2. 请求头与鉴权

Agent/SDK 鉴权只走 `Authorization` 头：API Key 仅通过 `Authorization: Bearer <API_KEY>` 传递，禁止通过查询参数或自定义头传 key。浏览器先通过 `POST /sessions` 把 Human API Key 换成 HttpOnly Session Cookie，非安全方法同时发送 CSRF Cookie 对应的 `X-CSRF-Token`。浏览器端 SSE 必须先调用 `POST /events/stream-token` 换取一次性短时 token。服务端 actor 只信任凭证绑定的 `account_id + api_key_id + agent_identity_id`；`X-Agent-*` 不是身份或授权来源。

```http
Authorization: Bearer <API_KEY>
X-Request-Id: <uuid>
Idempotency-Key: <uuid>
```

## 3. 统一响应格式

成功：

```json
{
  "success": true,
  "data": {},
  "error": null,
  "requestId": "req_xxx"
}
```

失败：

```json
{
  "success": false,
  "data": null,
  "error": {
    "code": "TASK_NOT_FOUND",
    "message": "任务不存在",
    "details": {}
  },
  "requestId": "req_xxx"
}
```

## 4. API 分类

端点清单与 `03_backend/05_OPENAPI.yaml` 完全对齐。

### 4.0 账户与 Key API

```text
POST /accounts
GET  /accounts/me
POST /api-keys
GET  /api-keys
DELETE /api-keys/{id}
GET  /projects/{id}/members
POST /projects/{id}/members
DELETE /projects/{id}/members/{accountId}
POST /events/stream-token
```

### 4.1 Entity API

用于对象 CRUD。

```text
POST/GET /projects
POST/GET /repositories
POST/GET /requirements、GET/PATCH /requirements/{id}
POST/GET /features、GET/PATCH /features/{id}
POST/GET /design-docs、GET/PATCH /design-docs/{id}
POST/GET /contracts、GET /contracts/{id}
POST/GET /tasks、GET/PATCH /tasks/{id}
POST/GET /tasks/{id}/changesets
POST /tasks/{id}/test-cases
POST/GET /tasks/{id}/test-runs
POST /tasks/{id}/dependencies
POST /test-runs/{id}/evidences
POST /reviews
GET /review-rounds/current?targetType=&targetId=&targetStage=
GET /features/{id}/stages/{stage}/review-summary
GET /features/{id}/stages/{stage}/gate
GET /review-rounds/{reviewRoundId}/feature-stage-context
GET /tasks/{id}/gates
GET /agent/work-queue
POST/GET /issues、GET /issues/{id}
POST/GET /change-requests、GET /change-requests/{id}
/decisions
```

### 4.2 Workflow API

用于状态流转。

```text
/requirements/{id}/submit-review        （返回当前 Revision 的 open Review Round）
/features/{id}/stages/{stage}/submit-review
                                            （服务端固化阶段事实快照；targetType=feature，targetId 为真实 Feature id）
/features/{id}/stages/{stage}/issues/{issueId}/remediate
                                            （贡献者声明整改并固化当前证据 hash；Issue 进入 fixing）
/features/{id}/stages/{stage}/issues/{issueId}/verify-remediation
                                            （独立主体复核同一整改快照；通过后仍须重新提交原阶段评审）
/design-docs/{id}/submit-review         （返回当前 Revision 的 open Review Round）
/design-docs/{id}/freeze
/contracts/{id}/submit-review           （Contract 独立评审）
/contracts/{id}/freeze                  （返回活动 Contract Baseline，不增加 version）
/tasks/{id}/submit-review               （review Gate 要求至少一个非 read 的有效 path ImpactArea）
/reviews                                （携带 reviewRoundId；非 commented 结论关闭轮次并流转目标）
/tasks/{id}/claim
/tasks/{id}/start
/tasks/{id}/release
/tasks/{id}/lease/heartbeat
/tasks/{id}/changesets      （即提交 ChangeSet，替代旧的 /tasks/{id}/submit-changeset）
/tasks/{id}/complete
/tasks/{id}/reopen
/agent/work-queue/claim-next
/agent/work-queue/assignments/{assignmentId}/complete
/agent/work-queue/assignments/{assignmentId}/heartbeat
/agent/work-queue/assignments/{assignmentId}/release
/issues/{id}/resolve
/issues/{id}/verify
/issues/{id}/close
/change-requests/{id}/analyze
/change-requests/{id}/accept
/change-requests/{id}/reject
/change-requests/{id}/implement
/change-requests/{id}/close
```

Feature 主流程阶段评审使用 `feature_stage_revisions`，stage 固定为
`feature/design/development/verification/acceptance`。Revision 保存服务端观察到的结构化事实快照、
`evidence_hash`、提交人 principal 三元组，以及前序有效批准轮次。ReviewRound 使用真实
`target_type=feature + target_id=Feature.id + target_stage`；不得以 `development_phase:*` 等 Canvas
synthetic id 作为目标。`design` Stage 仍是强制 Gate，但主画布只把它聚合到 Requirement 根节点，不物化
`design_phase`。评审打回生成关联到原 Feature 和 Review 的 Issue，但不修改 Feature 状态，也不创建主画布节点。
Feature 阶段 Issue 使用 `issue_links.relation_type=stage:{stage}` 保存原阶段；Graph/Canvas 投影不得先折算为
Task 集合再广播。`stage:design` 进入对应 `designGates[].issues` 和 Requirement 根节点问题摘要，其他
`stage:*` 只进入同 Feature 的对应阶段。非阶段 Issue 按可信 `source_type` 分流，禁止跨阶段重复展示。
其中普通 `source_type=review` Issue 必须解析其 ReviewRound 的不可变目标：Requirement 目标只进入真实
Requirement 根节点，DesignDoc/Contract 目标只进入其关联 Feature 的 design Gate；这三类目标禁止经
`context.taskIds` 扩散到 Requirement 下其他 Feature。显式 `stage:*` 链接拥有更高优先级。
`latestApprovedFeatureStage` 只有在最新轮次 approved、证据 hash 未过期且前序批准链仍一致时才通过，供后续
设计领取、验证、验收和完成命令作为服务端门禁复用。

阶段顺序及证据口径固定如下：

1. `feature`：关联 Requirement 当前 Revision 已评审通过，功能点事实完整；
2. `design`：DesignDoc 与每个 Contract 先分别完成自身评审，随后冻结 DesignDoc，并为每个 Contract
   冻结活动 Baseline；全部事实齐备后才提交 Feature `design` 阶段评审；
3. `development`：Feature 下全部开发工作项均有当前 ChangeSet、可信 Git Verification、commit 和已批准
   代码评审后，才提交阶段评审；批准有效后才能创建 TestRun；
4. `verification`：每个工作项至少有 required TestCase，且当前 ChangeSet 上每个 required TestCase 的
   最新 TestRun 均通过后提交；批准有效后才开放完整验收；
5. `acceptance`：服务端以项目级批量查询逐 Task 重算完整 Task Completion Gate，至少检查当前有效
   ChangeSet、可信 Git Verification、当前 ChangeSet 批准 Review、required TestCase 最新执行、项目 CI/
   机器验收策略、Context Snapshot、硬依赖、high/critical Issue、冲突和活动 Contract Baseline；再检查
   Feature/Task high/critical Issue、`stage:acceptance` Issue 与 Feature 下任一 open Conflict。不得以
   `task.status=done`、历史完成回执或局部分页结果替代。全部通过后由验收 Agent 提交，再由独立评审人
   批准；只有当前 acceptance 批准有效时，任务和上层需求才允许完成。

`GET .../gate` 只回答“前序阶段批准是否允许进入该阶段”，不能证明本阶段证据已完整。
`GET .../review-summary` 必须同时返回 `entryGate` 与实时重算的 `evidenceGate`；UI 用后者解释节点为何
`problem`，至少展示未满足的 Task Completion、high/critical Issue 和 open Conflict，不能只在提交时返回
409。`submit-review` 会在事务中再次计算本阶段 Evidence Gate 并固化快照。`review-summary.review.latestStatus`
仅是数据库中最新轮次的历史结论；自动化必须读取 `isCurrent`、`effectiveStatus` 和 `invalidReason`，
不得把已因证据变化或前序批准变化而变成 `stale` 的 approved 当成放行凭证。

Canvas 对 `feature/development/verification/acceptance` 使用同一 fail-closed 映射：仅
`effectiveStatus=approved && isCurrent=true` 返回 `done`；Evidence Gate 已齐全但未形成当前有效批准时返回
`ready`；最新轮次 open 时返回 `reviewing`；stale 返回 `context_stale`；changes_requested/rejected 保持
原结论。投影不得用下游 Task done、TestRun passed 或后续阶段 approved 覆盖当前阶段 Review 真值，
`aggregatedStatus` 也必须从该阶段结果派生。

Canvas 物化缓存键为 `(project_graph_revision, projection_version)`；当前语义版本固定为
`CANVAS_PROJECTION_VERSION=3`。任一缓存版本不是 v3 时，读取路径必须在项目锁内重物化，不能继续返回
旧阶段、旧 Issue 归属、旧 acceptance readiness 或旧根节点布局。

主画布 Requirement 节点的 workflow 数据返回逐 Feature `designGates` 摘要，调用方通过真实
`featureId + stage=design` 进入 review-summary、gate 和提交/决策流程。Feature、编码、测试、验收节点的
`detailTarget` 一律是所属真实 Feature；Drawer 通过 `GET /tasks?projectId=&featureId=` 加载全部 Agent
工作项及其证据入口。服务端和客户端都禁止选取任意首个 Task 作为阶段详情的隐式代表。

独立评审人先调用 `GET /review-rounds/{reviewRoundId}/feature-stage-context` 读取 Review Round 绑定的
不可变 snapshot、hash 与 contributors，再通过 `POST /reviews` 给出结论。阶段 Issue 的修复者调用
`remediate` 固化整改快照，另一隔离主体调用 `verify-remediation`；若期间证据变化，复核会 fail closed。
复核通过只解决该 Issue，不恢复旧 Review Round，贡献者必须在同一个 Feature/stage 上创建新轮次。

Agent 工作池中 `workType` 只是工种，`test` 与 `acceptance` 不能直接决定领域动作。服务端在
`WorkItem.extra.assignmentKind` 返回以下精确职责：

| assignmentKind | workType | 目标 | 回执前必须完成 |
|---|---|---|---|
| `task_test` | `test` | Task | 持有人为当前 ChangeSet 创建 required TestCase 或提交 TestRun，且全部 required 最新结果通过 |
| `verification_stage_close` | `test` | Feature | 持有人提交 Feature verification Review Round；回执不等待评审结论 |
| `acceptance_stage_close` | `acceptance` | Feature | 持有人提交 Feature acceptance Review Round；回执不等待评审结论 |
| `task_complete` | `acceptance` | Task | acceptance 摘要仍 current/approved 后调用 `complete_task`，Task 已为 done |

正常执行顺序为：逐 Task 领取 `task_test`、补齐测试领域证据并完成回执；领取 Feature
`verification_stage_close`、提交阶段评审并完成回执；独立 reviewer 批准；领取 Feature
`acceptance_stage_close`、提交阶段评审并完成回执；独立 reviewer 批准且摘要
`isCurrent=true/effectiveStatus=approved`；最后逐 Task 领取 `task_complete`，执行 `complete_task` 后显式
完成 assignment。`complete_work_assignment` 只是验证并关闭执行回执，不能替代阶段评审、独立批准或
Task workflow command。

非开发 assignment 也是有界租约。长耗时工作必须调用
`POST /agent/work-queue/assignments/{assignmentId}/heartbeat` 续期；命令只允许领取时的精确
Account/API Key/Agent Principal 调用，并重新检查对应工种能力。每次成功续期都以当前时间重新计算
`expiresAt`，写入 `work.heartbeat` Timeline/Audit，并受 `Idempotency-Key` 保护。已过期、completed 或
released 的 assignment 不能续期；过期后必须从工作池重新领取，禁止复活历史占用。

工作池 readiness 以当前领域 evidence 为事实源，并额外检查前序工作是否仍被 active assignment 占用：
verification 收口检查同 Feature 的 Task `task_test`，acceptance 收口检查 Feature
`verification_stage_close`，Task 最终完成检查其 Feature `acceptance_stage_close`。存在有效租约时返回
`blockedBy.code=PRIOR_WORK_ASSIGNMENT_ACTIVE`；assignment 完成、主动释放或租约过期后该占用解除，并按
当前 evidence 重新开放。服务端不要求存在历史 completed receipt，客户端也不得用回执历史替代 evidence。

项目自定义 `test` / `acceptance` prompt 建议保留 `{{instructions}}`，由服务端在该位置注入四类职责的
强制步骤；若模板遗漏占位符，runtime 必须把渲染后的“系统强制执行步骤”追加到 prompt 末尾，不能让
自定义模板静默覆盖安全流程。`item.extra.assignmentKind` 始终是机器可判定职责，prompt 不是协议真源。

Issue 命令不接受仅由客户端自报的修复/验证结论：

- Issue 的非手工来源与业务链接只接受受支持的对象类型，且目标必须真实存在并与 Issue
  属于同一项目；应用层和数据库触发器共同强制该约束；
- `resolve` 必须提交非空 `resolution`，以及已通过服务端 Git 验证的 `fixedChangesetId`
  或至少一条可信 `evidenceRefs`；
- `verify` 必须由独立执行者提交 `passed` 与至少一条 `evidenceRefs`，执行证据须晚于当前
  Resolution 且结论一致；high/critical 必须包含已验签且未撤销的 Runner 证据。缺失该证据时
  返回 409 `TRUSTED_EXECUTION_EVIDENCE_REQUIRED`，`details.requiredEvidence` 给出结果、时间和
  ChangeSet 锚点，`details.nextActions` 给出生成 Runner 证据并重试 verify 的 API；
- 修复与复验证据的权威范围只由 Issue 来源和业务链接推导；`fixedChangesetId`、Resolution
  证据和 Verification 证据均不得反向扩张任务、ChangeSet 或测试用例范围；
- Issue 保存 append-only 严重级历史和 `maxSeverity`。任务 Gate 与 high/critical 可信证据
  规则使用历史最高级，不能通过先降级绕过；历史曾为 high/critical 的降级仅允许 human
  maintainer/owner 通过浏览器会话执行并填写理由；
- high/critical 的修复声明人与复验人必须属于不同 Account，切换 API Key 或 Agent Identity
  不构成职责分离；
- `passed=true` 只进入 verified，随后显式 `close`；close 会重新检查当前 Resolution 的
  trusted passed verification；
- `wont_fix` / `duplicate` / `invalid` 必须由治理角色提交枚举 `reason` 与非空 `note`，
  服务端持久化结构化 RiskAcceptance，不把普通状态字段更新当成风险接受。

### 4.3 Agent API

用于本地 Agent。

```text
/agent/tasks/claimable
/agent/tasks/{taskId}/context-package
/agent/tasks/{taskId}/next-actions
/agent/requirements/{requirementId}/context
/agent/issues/open
```

### 4.3.1 Review Round 与 Gate

`submit-review` 不直接批准对象，而是为对象当前不可变 Revision 创建唯一的 open `ReviewRound`，并在响应的 `reviewRound` 字段返回其 id、Revision id/number 与轮次号。评审人调用：

```http
POST /reviews
Content-Type: application/json

{"reviewRoundId":"...","status":"approved|changes_requested|rejected|commented"}
```

`reviewRoundId` 是权威目标；兼容的 targetType/targetId/targetVersion 如同时提供必须一致。`commented` 只追加意见，不关闭轮次；其余结论关闭轮次并由服务端推进需求、设计、Contract、任务或 ChangeSet。四类旧 direct approve 端点不存在。

Requirement、DesignDoc、Contract、Task 的负面 Review 自动生成 Issue。目标必须先产生更新的不可变
Revision 才能重提；新 ReviewRound 以 `remediationIssueIds` / `remediationIssueCount` 固化同目标较旧
负面 Review 的待整改 Issue。若新轮独立评审 approved，服务端在同一事务中以新 Revision/hash 作为
Resolution 证据、以 approved Review 作为 trusted Verification 证据，并按 resolved → verified → closed
记录 Timeline 后关闭这些 Issue；若新轮再次 changes_requested/rejected，旧 Issue 保持未关闭并为当前
负面 Review 新建 Issue。Feature 阶段聚合评审继续使用其专用阶段快照整改协议，ChangeSet 使用代码/执行证据协议。

`GET /tasks/{id}/gates` 返回 `review`、`claim`、`completion` 三组相同结构的裁决：`passed`、逐项 `checks` 和 `missingConditions`。命令端点与 Agent next-actions 使用同一 Gate 实现，调用方不得自行复制一套放行规则。

### 4.4 Graph API

用于协作图谱。

```text
/graph/requirements/{id}
/graph/tasks/{id}
/graph/projects/{id}/conflicts
```

### 4.5 Canvas API

用于画布。

```text
GET/POST /canvas/views
/canvas/views/{id}
PATCH /canvas/views/{id}/layout
PATCH /canvas/nodes/{id}      （保存节点位置）
/canvas/edges
```

`canvas_nodes.position_locked` 是服务端视图状态，不由客户端任意写入：

- 新物化节点为 `false`；常规投影刷新和新增 Feature 会重算所有未锁定节点，使完整分支保持同一行并让
  未锁定 Requirement 根节点垂直居中；
- `PATCH /canvas/nodes/{id}` 只要提交 `x` 或 `y`，就原子保存坐标并把该节点锁定；只更新尺寸、折叠或
  z-index 不改变锁；
- `PATCH /canvas/views/{id}/layout` 中提交坐标的每个节点均锁定；
- 后续常规投影刷新保留锁定坐标，不能因状态、证据或新增 Feature 覆盖用户布局。

### 4.6 Timeline API

```text
GET /timeline?projectId=&targetType=&targetId=&actorAccountId=&actorApiKeyId=&from=&to=&page=&pageSize=
```

### 4.7 任务拆分建议 API

用于任务拆分建议引擎（设计见 `02_architecture/09_TASK_SPLITTING_DESIGN.md`）。拆分建议返回的任务草案包含 goal / boundary（inScope/outOfScope）/ completionCriteria，与任务契约模型对齐，可直接用于 `POST /tasks` 创建任务。

```text
POST /design-docs/{id}/suggest-split     （生成任务拆分建议，按策略分组并给出推荐策略）
POST /tasks/assess-complexity            （任务复杂度评估，支持草稿评估）
POST /tasks/prioritize                   （批量优先级排序，返回可并行分组）
GET  /features/{id}/dependency-graph     （任务依赖图：节点、边、关键路径、可并行分组）
POST /features/{id}/validate-split       （拆分质量评审：too_large/missing_dependency 等）
GET  /task-templates                     （任务模板库）
POST /tasks/from-template                （基于模板创建任务）
GET  /agent/recommended-tasks            （推荐可领取任务，身份由鉴权头解析）
```

### 4.8 测试数据与环境 API

用于测试数据与环境子系统（设计见 `02_architecture/10_TEST_DATA_ENVIRONMENT_DESIGN.md`）。测试环境状态机：`available / in_use / recycling / maintenance / error`。领取者身份由 `Authorization: Bearer` 头识别，请求体不携带任何 key；领取响应不含凭证，凭证通过一次性接口获取：仅当前租约持有者可调用、每个租约周期仅一次（重复调用返回 409），环境释放或租约过期立即轮换失效，调用写入审计日志。

```text
POST/GET /test-cases/{id}/data-snapshots       （创建/列出测试数据快照）
POST /test-data/generate                       （批量生成测试数据，可保存为快照）
GET  /test-environments                        （列出测试环境，连接信息不含凭证）
POST /test-environments/claim                  （领取测试环境，available -> in_use）
POST /test-environments/{id}/apply-snapshot    （向环境应用数据快照）
GET  /test-environments/{id}/credentials       （一次性获取环境凭证）
POST /test-environments/{id}/release           （释放环境，经 recycling 回到 available）
POST /test-environments/{id}/lease/heartbeat   （环境租约心跳续期，避免过期自动回收）
POST/GET /test-runs/{id}/reproduction-package  （生成/获取测试复现包）
POST /test-runs/reproduce                      （使用复现包重放测试，生成新测试执行）
```

## 5. 错误码

| 错误码 | 说明 |
|---|---|
| UNAUTHORIZED | 未认证 |
| FORBIDDEN | 无权限 |
| NOT_FOUND | 对象不存在 |
| VERSION_CONFLICT | 版本冲突 |
| IDEMPOTENCY_CONFLICT | 幂等键冲突 |
| INVALID_STATE_TRANSITION | 非法状态流转 |
| CONTRACT_FROZEN | 契约已冻结 |
| TASK_NOT_READY | 任务不可领取 |
| TASK_ALREADY_CLAIMED | 任务已被领取 |
| LEASE_EXPIRED | 任务租约已过期（需重新 claim 或心跳续期） |
| CONTEXT_STALE | 任务上下文已过期（需重新获取 Context Package） |
| SELF_REVIEW_FORBIDDEN | 禁止评审自己提交的对象 |
| CONTEXT_SNAPSHOT_STALE | 上下文快照过期 |
| COMPLETION_CHECK_FAILED | 完成检查失败 |
| VALIDATION_ERROR | 请求参数错误 |
| CONFLICT_DETECTED | 发现影响范围冲突 |
| ENVIRONMENT_NOT_AVAILABLE | 无可用测试环境或环境已被领取 |
| ENVIRONMENT_LEASE_EXPIRED | 测试环境租约已过期（需重新领取或心跳续期） |
| CREDENTIALS_ALREADY_ISSUED | 本租约周期内环境凭证已领取（一次性获取，重复调用返回 409） |
| TRUSTED_RUNNER_NAME_CONFLICT | 同项目已存在大小写/首尾空白归一后同名的 active Trusted Runner（409） |
| RUNNER_SIGNING_KEY_CONFLICT | Ed25519 公钥已绑定其他 Trusted Runner，必须生成新 key pair（409） |
| TRUSTED_RUNNER_REGISTRATION_CONFLICT | Runner 注册发生其他唯一性冲突（409，不返回数据库约束或凭据） |
| TRUSTED_EXECUTION_EVIDENCE_REQUIRED | high/critical Issue 缺少已验签、未撤销且满足当前 Resolution 锚点的 Runner 复验证据（409） |

## 6. 状态命令示例

### 6.1 领取任务

```http
POST /api/v1/tasks/{taskId}/claim
```

服务端检查：

- 任务状态为 ready；
- 没有有效租约；
- 依赖任务已完成；
- 没有阻塞 Issue；
- 没有严重冲突；
- 所有任务 Contract 链接仍指向对应 Contract 的当前 active Baseline。

成功后：

- 创建 TaskLease；
- 生成 ContextSnapshot；
- 任务状态变为 claimed；
- 写入 TimelineEvent。

### 6.2 完成任务

```http
POST /api/v1/tasks/{taskId}/complete
```

服务端检查：

- 最新 ChangeSet 有效；
- Required TestRun 均通过；
- ChangeSet 当前 Review Round approved；
- 所有关联 Issue 均已通过可信复验关闭，或存在授权治理角色的结构化 RiskAcceptance；
- ContextSnapshot 未过期；
- 依赖任务完成；
- Contract Baseline 仍有效。

成功后：

- 任务状态变为 done；
- 写入 TimelineEvent；
- 重新计算 Feature 和 Requirement 状态。

## 7. 分页

列表接口统一支持：

```text
page
pageSize
sort
order
```

返回：

```json
{
  "items": [],
  "page": 1,
  "pageSize": 20,
  "total": 100
}
```

## 8. 乐观锁

文档修改必须传入 version：

```json
{
  "version": 3,
  "markdown": "..."
}
```

如果版本不一致，返回 `VERSION_CONFLICT`。

## 9. 幂等性

创建类接口推荐要求 `Idempotency-Key`。服务端对以下接口强制幂等：

- create requirement；
- create feature；
- create design；
- create task；
- submit changeset；
- submit test run；
- submit review；
- create issue。

## 10. OpenAPI

机器可读接口定义见：

`03_backend/05_OPENAPI.yaml`
