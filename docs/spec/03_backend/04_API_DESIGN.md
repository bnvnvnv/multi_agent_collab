# API 设计说明

> 版本：v0.6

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
- 任务领取和完成共享服务端 Gate，并可通过查询接口解释失败原因；TaskContract 完整性由 Requirement split 统一裁决。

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
GET /requirements/{id}/stages/{stage}/review-summary
GET /requirements/{id}/stages/{stage}/gate
GET /tasks/{id}/stages/{stage}/review-summary
GET /tasks/{id}/stages/{stage}/gate
GET /tasks/{id}/gates
GET /agent/work-queue
POST/GET /issues、GET /issues/{id}
POST/GET /change-requests、GET /change-requests/{id}
/decisions
```

### 4.2 Workflow API

用于状态流转。

```text
/requirements/{id}/stages/{stage}/submit-review
                                            （唯一 Requirement 阶段提交入口；stage=analysis|design|split，
                                             要求精确执行占用，固化阶段事实）
/tasks/{id}/stages/{stage}/submit-review
                                            （stage=development|verification|acceptance，固化 Task 阶段事实）
/design-docs/{id}/submit-review         （返回当前 Revision 的 open Review Round）
/design-docs/{id}/freeze
/contracts/{id}/submit-review           （Contract 独立评审）
/contracts/{id}/freeze                  （返回活动 Contract Baseline，不增加 version）
/reviews                                （携带 reviewRoundId；非 commented 结论关闭轮次并流转目标）
/tasks/{id}/claim
/tasks/{id}/start
/tasks/{id}/release
/tasks/{id}/lease/heartbeat
/tasks/{id}/changesets      （即提交 ChangeSet，替代旧的 /tasks/{id}/submit-changeset）
/tasks/{id}/complete                    （deprecated，仅旧客户端兼容；主流程由 acceptance Review approved 原子完成）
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

主流程阶段评审使用 Requirement/Task 两类真实作用域：

| 阶段 | Review 目标 | 不可变证据载体 | 前序当前有效批准 |
|---|---|---|---|
| `analysis` | Requirement | 当前 `requirement_version` | 无 |
| `design` | Requirement + `target_stage=design` | `workflow_stage_revision` | 同 Requirement `analysis` |
| `split` | Requirement + `target_stage=split` | `workflow_stage_revision` | 同 Requirement `design` |
| `development` | Task + `target_stage=development` | `workflow_stage_revision` | Task 所属 Requirement `split` |
| `verification` | Task + `target_stage=verification` | `workflow_stage_revision` | 同 Task `development` |
| `acceptance` | Task + `target_stage=acceptance` | `workflow_stage_revision` | 同 Task `verification` |

`analysis` 路由复用 Requirement 原生 submit-review 和不可变版本；其余五个阶段在提交时保存服务端观察到的
结构化 snapshot、`evidence_hash`、贡献者 principal 三元组，以及前序有效批准轮次。ReviewRound 必须指向
真实 Requirement/Task 及其阶段 Revision；`requirement_design_phase:*`、`verification_phase:*` 等 Canvas
synthetic id 不是 API 目标。

阶段顺序及证据口径固定如下：

1. `analysis`：Requirement 当前 Revision 明确目标、范围、非目标、约束和验收口径；
2. `design`：DesignDoc 与每个 Contract 分别通过自身评审并冻结，Feature 作为该设计 Revision 的版本化、
   结构化产物一并固化；Feature 不进入主画布，也不单独承担主流程 Gate；
3. `split`：固化真实 Task Revision、Task 到 Feature 的覆盖、影响范围、依赖、Contract Baseline、边界和
   逐 Task 完成标准；拆分评审当前有效后，才首次派生 N 个 Task 分支；
4. `development`：单个 Task 的当前 ChangeSet、可信 Git Verification、commit 和 CI（如要求）齐备后提交；
   该 Task development ReviewRound 本身就是唯一代码审核，不存在前置的 ChangeSet ReviewRound；
5. `verification`：同一 Task 恰好一个测试阶段，其中可包含多个 required/optional TestCase；当前 ChangeSet
   上全部 required TestCase 的最新 TestRun 满足门禁后提交；
6. `acceptance`：对同一 Task 重算完整 Completion Gate，至少检查当前 ChangeSet、可信 Git Verification、
   Task development 当前有效批准、required TestCase 最新执行、CI/机器验收策略、Context Snapshot、硬依赖、Issue、冲突
   和活动 Contract Baseline。全部通过并获得当前有效 acceptance 批准后，Task 才允许完成；全部 Task
   验收通过后 Requirement 才能完成。

`GET .../gate` 回答前序阶段是否有当前有效批准，不能替代本阶段 Evidence Gate。`review-summary` 返回历史
`latestStatus` 以及 `isCurrent/effectiveStatus`；自动化只能把
`effectiveStatus=approved && isCurrent=true` 当作放行凭证。提交和批准时都必须重新核对前序批准链与当前
evidence hash；证据或前序批准变化后，旧 approved 变为 `stale`，不得自动复活。

产品审核状态统一映射为四态：无 open 轮次且可执行为 `available`，open 轮次为 `pending_review`，当前有效
批准为 `approved`，`changes_requested/rejected` 都展示为 `changes_requested`。active assignment/lease
是与审核状态正交的执行占用，由 worker busy 状态表达，不增加第五种审核结论。Task/evidence 的 canonical
`ready` 仍用于内部工作流，不得直接作为 Canvas 产品审核状态返回。

主画布首次只物化需求分析节点。分析批准后首次派生需求设计，设计批准后首次派生任务拆分，拆分批准后
首次派生每个真实 Task 的代码编写节点，development 批准后首次派生该 Task 的测试节点，测试批准后首次派生该 Task
的验收节点。已合法派生的节点在上游 stale 后必须保留身份和坐标、保持四态审核生命周期，并叠加
`blocked/context_stale` qualifier。
含 N 个已派生 Task 的完整投影固定为 `3 + 3N` 节点、`2 + 3N` 条 `workflow_next` 边。

Canvas 物化缓存键为 `(project_graph_revision, projection_version)`；当前语义版本固定为
`CANVAS_PROJECTION_VERSION=5`。任一旧版本必须在项目锁内重物化，不能继续返回 Feature 主节点、旧阶段
Issue 归属、旧 acceptance readiness 或旧布局列。

需求分析、需求设计和任务拆分节点的 `detailTarget` 都指向真实 Requirement，并携带对应 stage；开发、
测试和验收节点一律指向所属真实 Task。Feature 只在需求设计详情内展示；服务端和客户端都禁止用 Feature
或任意首个 Task 代理阶段详情。

评审人通过 ReviewRound 读取其绑定的不可变 Revision/snapshot/hash/contributors，再调用 `POST /reviews`。
负面结论生成关联原 Requirement/Task、原 stage 与 Review 的 Issue，不改变节点身份。整改发生在原作用域和
原阶段，修复后创建新 Revision 和新 ReviewRound；旧批准与旧快照永不恢复，也不得生成“打回”节点。

Agent 工作池中的 `workType` 只是工种，不能决定业务阶段。工作项必须明确真实 `scopeType + scopeId + stage`：
需求分析、需求设计、任务拆分分别作用于同一 Requirement；编码、测试、验收分别作用于同一 Task；对抗评审
作用于该阶段的 open ReviewRound。阶段 `submit-review` 成功时原子关闭对应 execution assignment；这不能
替代独立 `POST /reviews`。批准 Task acceptance 的同一事务会完成 Task，不存在额外主流程完成命令。

非开发 assignment 也是有界租约。长耗时工作必须调用
`POST /agent/work-queue/assignments/{assignmentId}/heartbeat` 续期；命令只允许领取时的精确
Account/API Key/Agent Principal 调用，并重新检查对应工种能力。每次成功续期都以当前时间重新计算
`expiresAt`，写入 `work.heartbeat` Timeline/Audit，并受 `Idempotency-Key` 保护。已过期、completed 或
released 的 assignment 不能续期；过期后必须从工作池重新领取，禁止复活历史占用。

工作池 readiness 以当前领域 evidence 和前序当前有效批准为事实源，并额外检查同一阶段是否已有 active
assignment。存在有效租约时返回 `blockedBy.code=PRIOR_WORK_ASSIGNMENT_ACTIVE`；assignment 完成、主动
释放或租约过期后占用解除，再按当前证据重新开放。服务端不以历史 completed receipt 代替 ReviewRound、
Evidence Gate 或前序批准，客户端也不得自行这样推导。

项目自定义 prompt 建议保留 `{{instructions}}`，由服务端注入该工作项的真实 scope、stage、前序 Gate、
产出要求和提交命令；模板遗漏占位符时，runtime 必须把“系统强制执行步骤”追加到 prompt 末尾。prompt
不是协议真源，Agent 必须以工作项结构化目标和服务端 Gate 为准。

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

`reviewRoundId` 是权威目标；兼容的 targetType/targetId/targetVersion 如同时提供必须一致。`commented` 只追加意见，
不关闭轮次；其余结论关闭轮次并由服务端推进需求、设计、Contract 或 Requirement/Task 工作流阶段。四类旧
direct approve 端点不存在。ChangeSet 提交不创建 ReviewRound；Task development 阶段承担唯一代码审核，
其终态结论投影到当前 ChangeSet 的 `status/reviewStatus`。

Requirement、DesignDoc、Contract、工作流阶段及历史 Task 的负面 Review 自动生成 Issue。目标必须先产生更新的不可变
Revision 才能重提；新 ReviewRound 以 `remediationIssueIds` / `remediationIssueCount` 固化同目标较旧
负面 Review 的待整改 Issue。若新轮独立评审 approved，服务端在同一事务中以新 Revision/hash 作为
Resolution 证据、以 approved Review 作为 trusted Verification 证据，并按 resolved → verified → closed
记录 Timeline 后关闭这些 Issue；若新轮再次 changes_requested/rejected，旧 Issue 保持未关闭并为当前
负面 Review 新建 Issue。Requirement/Task 阶段 Review 必须保留原 stage 链接；ChangeSet 仅作为 Task
development Revision 中的代码/Git/CI 证据。

TaskContract 不再单独 `submit-review`；Requirement split Revision 固化全部 TaskContract 并统一接受对抗评审。
服务端在 split 当前批准事务中把关联 `draft/changes_requested` Task 原子释放到 `ready`。历史无 stage 的
Task ReviewRound 与通用 `POST /reviews` 决策仍可读取和闭合，但不得用于创建新流程门禁。

`GET /tasks/{id}/gates` 返回 `claim`、`completion` 两组相同结构的裁决：`passed`、逐项 `checks` 和
`missingConditions`。命令端点与 Agent next-actions 使用同一 Gate 实现，调用方不得自行复制放行规则。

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

- 新物化节点为 `false`；常规投影刷新和新增 Task 分支会重算所有未锁定节点，使完整分支保持同一行并让
  未锁定 Requirement 根节点垂直居中；
- `PATCH /canvas/nodes/{id}` 只要提交 `x` 或 `y`，就原子保存坐标并把该节点锁定；只更新尺寸、折叠或
  z-index 不改变锁；
- `PATCH /canvas/views/{id}/layout` 中提交坐标的每个节点均锁定；
- 后续常规投影刷新保留锁定坐标，不能因状态、证据或新增 Task 分支覆盖用户布局。

### 4.6 Timeline API

```text
GET /timeline?projectId=&targetType=&targetId=&actorAccountId=&actorApiKeyId=&from=&to=&page=&pageSize=
```

### 4.7 任务拆分建议 API

用于任务拆分建议引擎（设计见 `02_architecture/09_TASK_SPLITTING_DESIGN.md`）。拆分工作只能在 Requirement
`design` 当前有效批准后领取。Feature 是该 design Revision 的结构化产物，不是拆分节点；创建 Task 时通过
`featureIds` 显式覆盖一个或多个 Feature。

建议草案包含 `goal`、`boundary`、`completionCriteria`、`testRequirements`、语义 ImpactArea 与依赖提示。
建议本身不创建 Task，也不包含由执行 Agent 才能确认的仓库 path、Feature 覆盖和 Contract Baseline；这些字段
必须在 `POST /tasks` 或 split 提交评审前补齐。每个 Task 的测试要求在其唯一测试节点内展开为多个 TestCase，
不生成独立测试 Task。DesignDoc 同时缺少结构化 impact 和非 deprecated Contract 时返回
`409 WORKFLOW_STAGE_EVIDENCE_INCOMPLETE`，`missingConditions` 含 `structured_design_or_contract`，且不返回
`src/*` 占位建议。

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

### 6.2 Task Acceptance 自动完成与兼容接口

标准六阶段主流程在独立 reviewer 批准当前 Task acceptance ReviewRound 时，于同一事务重算以下门禁并将
Task 置为 `done`。新客户端不得在批准后再编排完成命令。

旧客户端兼容端点仍保留，但不属于标准主流程：

```http
POST /api/v1/tasks/{taskId}/complete
```

acceptance 批准事务与兼容端点都必须检查：

- 最新 ChangeSet 有效；
- Required TestRun 均通过；
- Task development ReviewRound 当前有效批准（ChangeSet `reviewStatus=approved` 只是该结论的投影）；
- 所有关联 Issue 均已通过可信复验关闭，或存在授权治理角色的结构化 RiskAcceptance；
- ContextSnapshot 未过期；
- 依赖任务完成；
- Contract Baseline 仍有效。

acceptance 批准成功后：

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
