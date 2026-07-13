# 后端模块设计

> 版本：v0.3

## 1. 模块划分

后端建议按领域划分模块。

```text
auth
project
repository
requirement
feature
design
contract
task
task-splitting
changeset
test
test-env
review
issue
change-request
decision
conflict
timeline
canvas
agent-context
workflow
search
realtime
audit
```

## 2. Auth 模块

职责：

- Account；
- API Key；
- Agent Identity；
- Project Member；
- Scope 检查；
- 审计写入；
- 请求上下文解析。

端点归属：账户与 Key 管理端点（`POST /accounts`、`GET /accounts/me`、`POST/GET /api-keys`、`DELETE /api-keys/{id}`）与项目成员端点（`GET/POST /projects/{id}/members`、`DELETE /projects/{id}/members/{accountId}`）、SSE 一次性 token（`POST /events/stream-token`）均归属本模块。鉴权只走 `Authorization: Bearer` 头。

核心方法：

```text
authenticateApiKey
resolveActor
checkProjectPermission
checkScope
writeAuditLog
```

## 3. Requirement 模块

职责：

- 需求 CRUD；
- 需求版本；
- 需求评审；
- 需求状态汇总；
- 需求关联仓库；
- 需求关联功能点。

关键规则：

- 创建需求时生成 CanvasNode；
- 修改需求时生成版本；
- 需求进入 ready_for_design 前必须有验收标准；
- 需求完成由关联任务状态汇总。

## 4. Feature 模块

职责：

- 功能点 CRUD；
- 功能点版本；
- 功能点与需求关联；
- 功能点状态计算；
- 功能点到设计和任务的关系。

关键规则：

- 功能点必须绑定至少一个需求；
- 功能点最好绑定一个或多个验收标准；
- 功能点状态受设计、任务和测试影响。

## 5. Design 模块

职责：

- 设计文档 CRUD；
- 设计版本；
- 设计评审；
- 设计冻结；
- 关联功能点；
- 生成契约。

关键规则：

- 设计评审通过后可以冻结；
- 冻结后不能直接修改内容；
- 修改冻结设计必须创建 Change Request。

## 6. Contract 模块

职责：

- API Contract；
- Data Contract；
- Page Contract；
- Job Contract；
- Integration Contract；
- Contract 冻结；
- Contract 版本；
- 任务与 Contract 绑定。

契约类型（contract_type）：api、data、page、job、integration。

关键规则：

- 冻结 Contract 是并行开发的边界；
- 任务领取时记录 Contract version；
- Contract 变化会导致相关任务上下文过期。

## 7. Task 模块

职责：

- 任务契约 CRUD；
- 任务版本；
- Requirement split Revision 聚合全部任务契约并统一评审；
- 任务领取；
- 任务租约；
- 任务依赖；
- 任务状态计算；
- 完成检查。

关键规则：

- 任务 ready 前必须有目标、边界、影响范围、完成标准，且所属 Requirement split 当前批准；
- 任务完成不允许直接 PATCH；
- Task acceptance 当前批准事务必须重算完成条件并原子完成；complete command 仅兼容旧客户端；
- 任务领取生成 ContextSnapshot。

## 8. ChangeSet 模块

职责：

- ChangeSet 创建；
- commit 记录；
- PR/MR 记录；
- CI 状态；
- diff summary；
- 与任务和上下文快照绑定。

关键规则：

- ChangeSet 必须关联任务；
- ChangeSet 必须关联上下文快照；
- ChangeSet 是 Task development 的不可变代码/Git/CI 证据，提交不创建 ReviewRound 或 review 工作；
- Task development ReviewRound 是唯一代码审核，终态结论投影到当前 ChangeSet `status/review_status`；
- 如果基于过期上下文，需要标记 stale 或要求确认。

## 9. Test 模块

职责：

- TestPlan；
- TestCase；
- TestRun；
- TestEvidence；
- 测试结果汇总；
- 测试失败 Issue。

关键规则：

- 必要测试失败时任务变为 test_failed；
- 测试用例应绑定验收标准或任务完成标准；
- 测试执行必须绑定 ChangeSet。

## 10. Review 模块

职责：

- 评审创建；
- 评审绑定版本；
- 评审状态；
- 评审失败 Issue；
- Review 查询。

关键规则：

- Review target 必须包含 type、id、version（targetVersion 为必填字段，与 OpenAPI CreateReviewRequest 的 required 对齐）；
- 禁止评审自己提交的对象（SELF_REVIEW_FORBIDDEN）；
- changes_requested 会影响目标状态；
- approved 不一定意味着任务完成，还要测试通过。

## 11. Issue 模块

职责：

- Issue 创建；
- Issue 状态；
- Issue 与 TestRun/Review/Task/ChangeSet 关联；
- Issue 关闭验证。

关键规则：

- 测试失败和评审失败自动生成 Issue；
- high/critical Issue 未关闭时任务不能 done。

## 12. Agent Context 模块

职责：

- 聚合任务开发上下文；
- 生成 Context Package；
- 计算 next actions；
- 查询 claimable tasks；
- 检查上下文是否过期。

这是 Agent 的关键入口。

## 13. Canvas 模块

职责：

- CanvasNode；
- CanvasEdge；
- 视图布局；
- 单需求图谱；
- 节点状态投影；
- 节点位置保存。

关键规则：

- Canvas 数据来自业务图谱；
- CanvasEdge 不代替业务关系。

## 14. Workflow 模块

职责：

- 状态机；
- workflow command；
- 状态准入检查；
- 完成检查；
- 事件发布。

## 15. Search 模块

职责：

- 跨需求、设计、任务、测试、评审搜索；
- 状态过滤；
- 红色节点过滤；
- Agent 过滤。

全文搜索使用 PostgreSQL 内置能力，后续可接入独立搜索引擎。

## 16. Realtime 模块

职责：

- SSE/WebSocket；
- 订阅项目事件；
- 推送画布刷新；
- 推送任务状态变化；
- SSE 浏览器端订阅前先经 `POST /events/stream-token` 换取一次性 token（归属 Auth 模块签发）。

实时通道使用 SSE，WebSocket 作为可选实现。

## 17. Conflict 模块

职责：

- 影响范围冲突检测（检测时机与规则见 `08_CONFLICT_DETECTION.md`）；
- 冲突落库：写入 `conflicts` 表（project_id、conflict_type、area_type、area_identifier、task_ids、severity、status、detected_at）；
- 冲突查询：`GET /graph/projects/{id}/conflicts`；
- 严重冲突生成 Issue 并阻断 claim/complete。

## 18. Task Splitting 模块

职责：

- 在 Requirement design 当前批准、split 执行工作已领取后，基于 DesignDoc 结构化 impact 或关联有效 Contract
  生成开发 Task 草案（`POST /design-docs/{designId}/suggest-split`）；Feature 只是设计产物，一个 Task 可覆盖
  多个 Feature；
- 每个草案包含 goal、boundary、completionCriteria、testRequirements、ImpactArea 和依赖提示；测试要求归入
  该 Task 唯一测试节点，不创建独立测试 Task；无结构化设计或有效 Contract 时返回
  `409 WORKFLOW_STAGE_EVIDENCE_INCOMPLETE`，不生成 `src/*` 占位草案；
- 任务复杂度评估与优先级排序（assess-complexity、prioritize）；
- 任务依赖分析、拆分质量检查与任务模板、智能任务推荐。

详细设计见 `02_architecture/09_TASK_SPLITTING_DESIGN.md`。

## 19. Test Env 模块

职责：

- 测试数据快照的创建、应用与批量数据生成；
- 测试环境池管理与租用（claim/release、租约过期自动回收、扩缩容）；
- 一次性凭证下发与轮换（每租约周期仅可成功获取一次）、测试复现包生成与复现。

详细设计见 `02_architecture/10_TEST_DATA_ENVIRONMENT_DESIGN.md`。
