# 00_START_HERE — 文档包使用说明

版本：v0.4
日期：2026-07-13

这是一套用于启动本地 Agents 实现“多 Agent 协作开发系统”的完整文档包。文档包分为产品、架构、后端、前端、Agent Skill、工程实施、测试验收、运维和模板九大部分。

仓库根目录的 [`AGENTS.md`](../../AGENTS.md) 是唯一 Agent 执行规则入口；本文其余相对路径均以
`docs/spec/` 为根。

## 1. 你要构建的系统是什么

本系统是一个面向多 Agent 并行研发的协作平台，按"一次交付完整端到端系统"定位构建。它通过统一事实源和协作图谱解决以下问题：

- 多个 Agent 对需求理解不一致；
- 设计文档和任务拆分散落在不同上下文；
- 开发任务边界不清；
- 多个 Agent 同时修改同一接口、表、类或页面而不知道；
- commit、测试、评审和任务之间缺少可追溯关系；
- 测试失败和评审打回后，后续 Agent 无法完整复现；
- 需求变更后，已开发任务是否过期无法判断；
- 人类用户无法通过一个界面看到研发链路全貌。

## 2. 本文档包的核心设计判断

### 2.1 画布不是事实源

无限画布是系统主界面，但不是核心数据结构。底层核心是“研发协作图谱”。

```text
Requirement
 -> Analysis Revision + Review
 -> Design Revision + Review
      -> DesignDoc / API/Data/Page Contract / Feature
 -> Split Revision + Review
      -> N x TaskContract
           -> ChangeSet -> TestCase/TestRun -> Acceptance
 -> Review / Issue / Timeline
```

该关系图表达事实归属与追溯：Feature 是需求设计阶段的版本化结构化产物，不是主画布节点；TaskContract
只有在任务拆分当前有效批准后才首次派生到主流程。

画布只是这些对象和关系的可视化投影。

### 2.2 文档必须结构化

需求、设计和任务都必须同时保存：

- Markdown：给人类阅读和编辑；
- JSON：给 Agent 查询、理解、校验和自动化执行。

### 2.3 Agent 不能只靠 CRUD 协作

系统必须提供 Workflow API，例如：

- submit for review
- approve
- request changes
- freeze contract
- claim task
- submit changeset
- submit test run
- approve Task acceptance（服务端原子完成 Task）

Agent 不应该直接 PATCH 状态。

### 2.4 并行开发必须有冲突检测

任务需要声明影响范围：

- API
- Class
- Table
- Page
- Job
- Config
- Repository path

系统需要发现并提示潜在冲突。

## 3. 推荐阅读顺序

### 阶段 1：理解产品

1. `01_product/01_PRODUCT_BRIEF.md`
2. `01_product/02_PRODUCT_REQUIREMENTS.md`
3. `01_product/03_SCOPE_AND_MVP_PLAN.md`

### 阶段 2：理解系统设计

1. `02_architecture/01_SYSTEM_ARCHITECTURE.md`
2. `02_architecture/02_DOMAIN_MODEL.md`
3. `02_architecture/03_COLLABORATION_GRAPH.md`
4. `02_architecture/04_STATUS_MACHINES.md`（全系统状态枚举唯一真源）
5. `02_architecture/05_EVENT_AND_TIMELINE_MODEL.md`（全系统事件类型唯一真源）
6. `02_architecture/06_SECURITY_AND_PERMISSION_MODEL.md`（权限主规范）
7. `02_architecture/08_REALTIME_COLLABORATION_DESIGN.md`
8. `02_architecture/09_TASK_SPLITTING_DESIGN.md`
9. `02_architecture/10_TEST_DATA_ENVIRONMENT_DESIGN.md`
10. `02_architecture/11_AGENT_IDENTITY_PERMISSION_DESIGN.md`（06 的细化实现）

### 阶段 3：实现后端

1. `03_backend/01_BACKEND_MODULE_DESIGN.md`
2. `03_backend/02_DATABASE_DESIGN.md`
3. `03_backend/03_DATABASE_SCHEMA.sql`
4. `03_backend/04_API_DESIGN.md`
5. `03_backend/05_OPENAPI.yaml`
6. `03_backend/09_CI_INTEGRATION.md`
7. `03_backend/10_MACHINE_ACCEPTANCE.md`

### 阶段 4：实现 Agent Skill

1. `05_agent_skill/SKILL.md`
2. `05_agent_skill/01_AGENT_WORKFLOW_PROTOCOL.md`
3. `05_agent_skill/03_AGENT_CONTEXT_PACKAGE_SPEC.md`

### 阶段 5：实现前端和画布

1. `04_frontend/01_FRONTEND_UX_SPEC.md`
2. `04_frontend/02_CANVAS_INTERACTION_SPEC.md`
3. `04_frontend/03_NODE_VISUAL_SPEC.md`
4. `04_frontend/05_UI_DESIGN_SYSTEM.md`

### 阶段 6：工程化验收

1. `07_testing_acceptance/01_TEST_STRATEGY.md`
2. `07_testing_acceptance/02_ACCEPTANCE_CRITERIA.md`
3. `07_testing_acceptance/03_E2E_SCENARIOS.md`
4. `07_testing_acceptance/05_ENGINEERING_ACCEPTANCE_CHECKLIST.md`

### 阶段 7：部署与运维

1. `08_operations/01_DEPLOYMENT_GUIDE.md`
2. `08_operations/03_BACKUP_AND_RECOVERY.md`
3. `08_operations/05_OBSERVABILITY.md`
4. `08_operations/06_FRONTEND_RELEASE.md`

## 4. 给本地 Agent 的启动命令建议

如果你使用支持读取仓库文档的本地 Agent，可以这样下达任务：

```text
请先阅读 AGENTS.md 和 docs/spec/00_START_HERE.md，然后基于 docs/spec/06_engineering/02_ENGINEERING_TASK_BREAKDOWN.md 按 Phase 顺序实现完整系统（全部 Phase 均为交付范围）。
要求严格遵守 docs/spec/03_backend/05_OPENAPI.yaml、docs/spec/03_backend/03_DATABASE_SCHEMA.sql 和 docs/spec/07_testing_acceptance/02_ACCEPTANCE_CRITERIA.md。
每完成一个模块，更新实现状态并运行对应测试。
```

## 5. 完整系统验收口径

验收标准不是 UI 漂亮，而是完整协作闭环可用，且以全功能为准：

- API Key 可创建并鉴权；
- Requirement analysis/design/split 与逐 Task development/verification/acceptance 可创建版本并对抗评审；
- Feature 作为需求设计的版本化结构化产物可维护，但不作为主画布阶段；
- Contract 可冻结；
- 任务可领取；
- Agent 可获取 Context Package；
- ChangeSet 可绑定任务；
- 测试用例和测试执行可绑定 ChangeSet；
- 评审和测试失败可生成 Issue；
- 状态自动流转；
- 画布能展示协作图谱；
- 时间线能追溯所有关键动作；
- Q 版小人动画随任务状态切换（idle/busy/error/celebrate）；
- 人类多人实时画布可用（在线列表/编辑软锁/拖拽同步）；
- 冲突检测可见（冲突提示与冲突视图）；
- Change Request 闭环（申请、影响分析、接受/拒绝、后续任务）；
- 测试环境可领取。

## 6. 文档包产物说明

文档包中包含：

- Markdown 文档：设计、流程、验收、模板；
- YAML：OpenAPI 和工程任务清单；
- SQL：数据库表结构；
- JSON：示例数据和上下文包；
- CSV：验收测试用例矩阵。

当前仓库将文档包维护在 `docs/spec/`，并通过 `npm run check:docs` 校验 manifest 与 checksum。
