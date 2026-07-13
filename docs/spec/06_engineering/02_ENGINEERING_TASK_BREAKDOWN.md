# 工程任务拆分

> 版本：v0.3

本拆分覆盖完整端到端系统的一次交付范围，所有 EPIC/TASK 均为正式交付项。

## EPIC-001 工程初始化

### TASK-001 后端工程初始化

目标：创建后端服务。

交付：

- 项目结构；
- health check；
- 配置管理；
- 日志；
- 测试框架。

验收：

- `GET /health` 返回 OK；
- 单元测试可运行；
- Docker Compose 可启动。

### TASK-002 前端工程初始化

目标：创建前端应用。

交付：

- React/TypeScript；
- 路由；
- API client；
- 基础布局；
- 测试框架。

验收：

- 首页可访问；
- 可调用 health API。

### TASK-003 数据库迁移初始化

目标：引入 PostgreSQL 和迁移工具。

交付：

- migration；
- seed；
- schema check。

验收：

- 数据库可重建；
- 初始表可创建。

## EPIC-002 身份与权限

### TASK-010 Account 和 API Key

目标：实现账户和 API Key。

交付：

- Account 表；
- API Key 创建；
- Key hash；
- Scope；
- 鉴权中间件。

验收：

- 无 Key 请求被拒绝；
- 有效 Key 可访问；
- Scope 不足返回 403。

### TASK-011 Agent Identity

目标：记录 Agent 身份。

交付：

- AgentIdentity 表；
- 请求头解析；
- Timeline actor 显示。

验收：

- 时间线可显示 Account/API Key/Agent。

## EPIC-003 需求与设计产物数据底座

### TASK-020 Requirement CRUD + Version

交付：

- 创建/查询/更新；
- Markdown + JSON；
- Version；
- Timeline。

验收：

- 修改时版本递增；
- 版本冲突返回 409。

### TASK-021 Feature CRUD + Relations

交付：

- 创建功能点；
- 关联需求；
- 绑定验收标准。

运行时约束：Feature 只能作为 Requirement design 阶段的版本化结构化产物创建/更新；analysis 未批准时
不得进入该工作，Feature 不生成主画布节点。

验收：

- 单需求可查询功能点。

## EPIC-004 设计与契约

### TASK-030 DesignDoc CRUD + Version

交付：

- 设计文档；
- 关联功能点；
- 评审；
- Timeline。

### TASK-031 Contract CRUD + Freeze

交付：

- API/Data/Page/Job Contract；
- Contract Version；
- Freeze 命令；
- 冻结后禁止直接改。

验收：

- 冻结 Contract PATCH 返回 CONTRACT_FROZEN。

## EPIC-005 任务契约和工作流

### TASK-040 TaskContract CRUD

交付：

- goal；
- boundary；
- impactAreas；
- dependencies；
- completionCriteria。

验收：

- 缺少关键字段的 TaskContract 不能通过 Requirement split 证据门禁。

### TASK-041 Task Workflow

交付：

- Requirement split 统一 submit review / approve；
- ready；
- claim；
- complete；
- reopen。

验收：

- split 当前批准原子将关联 draft Task 释放到 ready，且不创建逐 Task 契约评审；
- 任务完成前检查测试和评审证据。

### TASK-042 Task Lease

交付：

- 租约；
- heartbeat；
- 过期释放。

验收：

- 已领取任务不能被其他 Agent 领取；
- 租约过期可重新领取。

## EPIC-006 ChangeSet

### TASK-050 Submit ChangeSet

交付：

- ChangeSet；
- repositoryId / source branch / headCommitSha（base 由服务端目标 ref 推导）；
- 服务端 Git Verification 及派生 commits / changedFiles / diffHash；
- diffSummary；
- contextSnapshotId。

验收：

- 任务未领取不能提交；
- stale context 返回错误或标记。

## EPIC-007 测试和评审

### TASK-060 TestCase/TestRun

交付：

- 测试用例；
- 测试执行；
- 绑定 ChangeSet；
- 失败生成 Issue。

验收：

- failed TestRun 让任务变红。

### TASK-061 Review

交付：

- 评审；
- 绑定 target version；
- approved / changes_requested；
- 失败生成 Issue。

验收：

- ChangeSet 提交不创建独立 ReviewRound/review 工作；Task development ReviewRound 固化当前
  ChangeSet/Git/CI，并作为唯一多轮代码审核；其当前批准可参与完成门禁。

## EPIC-008 Agent Context

### TASK-070 Context Package

交付：

- 聚合需求、功能点、设计、契约、任务、依赖、测试、评审、Issue；
- 生成 ContextSnapshot。

验收：

- 开发 Agent 一次 API 获取完整上下文。

### TASK-071 Next Actions

交付：

- 根据状态返回 allowedActions；
- 推荐下一步。

验收：

- test_failed 返回 get_failed_tests / submit_changeset。

## EPIC-009 画布

### TASK-080 Canvas Data

交付：

- CanvasNode；
- CanvasEdge；
- 单需求 graph 转 canvas。

### TASK-081 Canvas UI

交付：

- 节点展示；
- 连线；
- 状态颜色；
- 详情抽屉；
- Markdown 渲染。

验收：

- 红色测试失败节点可点开看到 Issue。

## EPIC-010 冲突和变更

### TASK-090 ImpactArea Conflict Detection

交付：

- 创建/领取/提交时检测冲突；
- 生成 Issue。

### TASK-091 Change Request

交付：

- 变更请求；
- 影响对象；
- 接受/拒绝；
- 标记上下文过期。

## EPIC-011 工程验收

### TASK-100 API Test Suite

### TASK-101 State Machine Test Suite

### TASK-102 E2E Acceptance Suite

### TASK-103 Acceptance Report

## EPIC-012 Q 版动画与实时协作

### TASK-110 Q 版小人四态动画

交付：

- idle / busy / error / celebrate 四态动画资源；
- 动画与节点/任务状态绑定切换（见 `04_frontend/03_NODE_VISUAL_SPEC.md`）。

验收：

- 节点/任务状态变化时小人在四态间正确切换，视口外动画暂停。

### TASK-111 SSE stream token 与实时事件通道

交付：

- `POST /events/stream-token` 一次性 token 签发；
- 浏览器 EventSource 订阅项目事件流。

验收：

- 浏览器端不暴露 API Key/会话凭证于 URL 即可订阅事件流，画布可实时刷新。

### TASK-112 在线列表与编辑软锁

交付：

- presence 上报与在线用户/Agent 列表；
- 文档编辑软锁（edit-lock）及画布节点编辑者徽标呈现。

验收：

- 他人编辑文档时对应节点显示编辑者徽标，软锁到期或释放后徽标消失。

### TASK-113 画布拖拽同步

交付：

- `canvas.node.moved` 事件节流广播；
- last-write-wins 位置合并与最终位置落库。

验收：

- 两个浏览器会话拖拽同一节点，最终位置一致且实时可见。

## EPIC-013 任务拆分建议引擎

详细设计见 `02_architecture/09_TASK_SPLITTING_DESIGN.md`。

### TASK-120 拆分建议 API

交付：

- `POST /design-docs/{designId}/suggest-split`；
- by_api / by_data / by_layer 等策略识别与建议生成。

验收：

- Requirement design 当前批准后才能领取唯一 split 执行工作；Feature 只作为设计产物，不派生拆分工作；
- 含多个 API 的结构化设计能返回 by_api 开发 Task 草案，草案包含 goal、boundary、completionCriteria、
  testRequirements、ImpactArea、依赖与理由；一个 Task 可在创建时绑定多个 `featureIds`；
- 缺少结构化 impact 和有效 Contract 时返回 `409 WORKFLOW_STAGE_EVIDENCE_INCOMPLETE`，不生成 `src/*`
  或独立测试 Task 占位草案。

### TASK-121 复杂度评估与优先级排序

交付：

- `POST /tasks/assess-complexity`；
- `POST /tasks/prioritize`（归一化加权公式）。

验收：

- 综合得分按归一化公式计算并落在 0-100 区间，level 阈值判定正确。

### TASK-122 依赖分析与拆分质量检查

交付：

- `GET /features/{featureId}/dependency-graph`；
- `POST /features/{featureId}/validate-split`。

验收：

- too_large / missing_dependency / duplicate_impact 等问题可被检出并给出建议。

### TASK-123 任务模板与智能推荐

交付：

- `POST /tasks/from-template` 模板建任务；
- `GET /agent/recommended-tasks` 按 Agent 能力推荐任务。

验收：

- 使用模板创建的任务自动生成描述与影响范围，推荐列表按匹配得分排序。

## EPIC-014 测试数据与环境子系统

详细设计见 `02_architecture/10_TEST_DATA_ENVIRONMENT_DESIGN.md`。

### TASK-130 测试数据快照与生成器

交付：

- `POST /test-cases/{testCaseId}/data-snapshots`；
- `POST /test-environments/{envId}/apply-snapshot`；
- `POST /test-data/generate` 批量数据生成。

验收：

- 同一快照可在环境上重复应用且应用后校验通过。

### TASK-131 测试环境池与租用

交付：

- 环境 claim / release；
- 租约过期自动回收（recycling → available）；
- 环境池扩缩容配置。

验收：

- 已租用环境不能被他人租用，租约过期后自动回收并回到 available。

### TASK-132 一次性凭证

交付：

- `GET /test-environments/{id}/credentials`；
- 凭证轮换与审计写入。

验收：

- 每个租约周期内凭证只能成功获取一次（再次调用返回 409 CREDENTIALS_ALREADY_ISSUED），环境释放或租约过期后凭证立即失效。

### TASK-133 测试复现包

交付：

- 失败 TestRun 自动生成复现包；
- `POST /test-runs/reproduce` 在指定环境复现。

验收：

- 失败测试自动产出复现包，且可在新环境上复现并对比差异。

## EPIC-015 Agent RBAC 中间件

详细设计见 `02_architecture/06_SECURITY_AND_PERMISSION_MODEL.md`、`02_architecture/11_AGENT_IDENTITY_PERMISSION_DESIGN.md`。

### TASK-140 三层判定链中间件

交付：

- API Key scope → ProjectMember 项目角色 → AgentRole 业务规则的统一权限中间件；
- 全部业务端点接入。

验收：

- 任一层拒绝即返回 403，跨项目读取被拒绝。

### TASK-141 AgentRole 业务规则

交付：

- AgentRole 角色定义与动态规则加载；
- approve / freeze 等敏感动作的角色限制。

验收：

- 未被授权角色调用 approve/freeze 端点被拒绝，SELF_REVIEW_FORBIDDEN 规则生效。

### TASK-142 权限审计

交付：

- 判定结果（含拒绝层级与原因）写入 AuditLog。

验收：

- 被拒绝的请求可在审计日志中查到判定层级与原因。
