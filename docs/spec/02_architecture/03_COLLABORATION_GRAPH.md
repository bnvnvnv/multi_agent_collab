# 研发协作图谱设计

版本：v0.6
日期：2026-07-12

## 1. 设计目标

研发协作图谱是系统的核心事实表达。它记录从需求到交付的完整关系。

无限画布展示的内容来自协作图谱。

## 2. 图谱节点类型

| 类型 | 说明 |
|---|---|
| project | 项目 |
| repository | 代码仓库 |
| requirement | 需求 |
| feature | 功能点 |
| design_doc | 设计文档 |
| api_contract | 接口契约 |
| data_contract | 数据契约 |
| page_contract | 页面契约 |
| job_contract | 定时任务契约 |
| integration_contract | 集成契约 |
| task | 任务契约 |
| impact_area | 影响范围 |
| changeset | 变更集 |
| commit | Git commit |
| pull_request | PR/MR |
| test_case | 测试用例 |
| test_run | 测试执行 |
| review | 评审 |
| issue | 问题 |
| change_request | 变更请求 |
| decision | 决策记录 |

## 3. 图谱边类型

| 边类型 | 起点 | 终点 | 含义 |
|---|---|---|---|
| project_contains | project | 任意对象 | 项目包含 |
| requirement_relates_repository | requirement | repository | 需求关联仓库 |
| requirement_has_feature | requirement | feature | 需求拆分出功能点 |
| feature_has_design | feature | design_doc | 功能点设计 |
| design_defines_contract | design_doc | contract | 设计定义契约 |
| feature_has_task | feature | task | 功能点拆分任务 |
| task_implements_contract | task | contract | 任务实现契约 |
| task_declares_impact | task | impact_area | 任务影响范围 |
| task_depends_on_task | task | task | 任务依赖（含依赖子类型，见下） |
| task_conflicts_with_task | task | task | 任务冲突 |
| task_has_changeset | task | changeset | 任务代码变更 |
| changeset_has_commit | changeset | commit | 变更集包含 commit |
| task_has_test_case | task | test_case | 任务测试用例 |
| test_case_has_run | test_case | test_run | 测试执行 |
| review_targets | review | 任意对象 | 评审对象 |
| issue_relates_to | issue | 任意对象 | 问题关联 |
| change_request_affects | change_request | 任意对象 | 变更影响 |
| decision_relates_to | decision | 任意对象 | 决策关联 |

### 3.1 task_depends_on_task 的依赖子类型

`task_depends_on_task` 边携带 `dependency_type` 属性，取值与 09_TASK_SPLITTING_DESIGN.md 对齐：

| 依赖子类型 | 含义 |
|---|---|
| blocks | 强阻塞：B 必须等 A 完成后才能开始 |
| prefers | 建议顺序：B 最好在 A 之后进行，但不强制 |
| shares_resource | 共享资源：A 与 B 操作同一资源，需要协调执行 |
| data_flow | 数据流：A 的输出是 B 的输入 |

## 4. Canonical 单需求图谱

Canonical graph 是完整事实源，必须保留所有事实对象和关系。它不受主画布为提升可读性而进行的聚合影响：

```text
Requirement
  ├── Repository
  ├── Feature A
  │   ├── DesignDoc A
  │   │   ├── APIContract
  │   │   └── DataContract
  │   ├── Task A1
  │   │   ├── ImpactArea
  │   │   ├── ChangeSet
  │   │   │   └── Commit
  │   │   ├── TestCase
  │   │   │   └── TestRun
  │   │   ├── Review
  │   │   └── Issue
  │   └── Task A2
  └── Feature B
```

上图中的 Task 是 TaskContract/Agent 执行契约，不是界面主面板中的功能点。一个 Feature 可以关联多个
TaskContract；设计、开发、测试、评审、验收、分诊和拆分等工作对 Agent 都是可执行工作项，但不因此
成为主流程的业务节点。

## 5. 图谱投影视图

系统应支持主流程投影和多种专项审计视图。任何投影都不得反向覆盖 canonical graph，也不得因节点聚合
丢失版本、证据、评审或问题事实。

### 5.1 单需求主流程投影

默认产品画布固定展示：

```text
需求与方案设计 -> 功能点 -> 编码实现 -> 测试用例 -> 完整验收
```

投影规则：

- 每个 Requirement 只生成一个“需求与方案设计”根节点；该节点聚合 Requirement 分析/评审和所属
  Feature 的方案设计 Gate，不把每份 DesignDoc 或每轮 design Review 展开为主流程节点；
- 每个 Feature 生成一条横向泳道，包含 Feature 和三个合成交付阶段节点；
- 合成节点类型只包括 `development_phase`、`verification_phase`、`acceptance_phase`；`design_phase`
  不再物化为可见节点，底层 `design` Stage、DesignDoc、Contract、Revision、ReviewRound 和 Gate 仍是
  canonical facts；
- 对含 N 个 Feature 的单需求画布，可见节点数必须为 `1 + 4N`，`workflow_next` 边数必须为 `4N`；
- 每个 Feature 与自己的编码、测试、验收节点严格一对一，禁止跨 Feature 共用交付节点；
- 每个功能点恰好一个“测试用例”阶段节点，该节点可聚合任意数量 TestCase 和 TestRun；
- TaskContract、ImpactArea、Contract、ChangeSet、Commit、TestCase、TestRun、Review、Issue、
  ChangeRequest 和 Decision 不独立出现在主流程画布；
- 每个阶段节点携带 `detailTarget`、评审轮次摘要、关键计数、Agent 工位摘要和未关闭 Issue 摘要；根节点
  详情必须能查看各 Feature 的 design Gate，编码节点必须能说明其前置 design Gate 是否满足；
- 阶段状态由服务端基于完整 canonical facts 聚合，前端不得依据懒加载子集计算；
- `feature`、`development_phase`、`verification_phase` 和 `acceptance_phase` 只有在本阶段 Review
  `effectiveStatus=approved` 且 `isCurrent=true` 时才能投影为 `done`/green；本阶段证据齐全但尚无当前
  有效批准时投影为 `ready`，最新轮次 open 时为 `reviewing`，批准失效时为 `context_stale`，打回或拒绝
  时为 `changes_requested`/`rejected`；
- 每个节点只由自己的阶段证据和 Review 真值决定完成状态。Task 已 done、测试已通过或下游阶段已批准，
  都不得把尚未当前批准的上游节点回染为 `done`/green；
- 评审打回、测试失败和返工只更新原阶段的聚合状态与时间线，不创建“打回”或“返工”节点；
- `issue_links.relation_type=stage:{stage}` 必须原样进入 canonical edge，并按 `Feature + stage` 精确投影：
  design Issue 进入根节点对应 design Gate，其他阶段 Issue 只进入原阶段。普通 `test_run`、`review`、
  `ci_run` 和 `escalation` Issue 同样按来源落在测试、编码或验收阶段，不得散布到同一 Feature 的其他节点；
- 普通 Review Issue 必须跟随其不可变 Review 目标：Requirement Review Issue 只进入该 Requirement 根节点，
  DesignDoc/Contract Review Issue 只进入其关联 Feature 的 design Gate；不得通过 Task 聚合上下文把这两类
  Issue 广播到 Requirement 下全部 Feature。显式 `stage:*` 链接优先于普通来源推断；
- 多轮对抗评审始终绑定不可变版本：Requirement 使用 Requirement Revision；Feature 的各主流程阶段使用
  `feature_stage_revisions` 的服务端事实快照。阶段 ReviewRound 目标固定为真实
  `target_type=feature + target_id=Feature.id + target_stage`，历史轮次在原节点详情内展示；
- acceptance 的 Evidence Gate 必须逐 Task 重算完整 Task Completion Gate，不得用 `task.status=done` 或
  局部已加载 Task 替代。至少覆盖当前有效 ChangeSet、可信 Git Verification、绑定当前 ChangeSet 的批准
  代码 Review、required TestCase 最新执行、项目 CI/机器验收策略、当前 Context Snapshot、硬依赖、
  high/critical Issue、冲突和活动 Contract Baseline；同时检查 Feature/Task high/critical Issue、
  `stage:acceptance` Issue 与 Feature 下任一 open Conflict。全部通过但尚无 current acceptance approval 时
  才投影为 `ready`；所有功能点的完整验收当前批准有效后，Requirement 才能完成。

合成阶段只具有投影身份，不是新的领域事实，也不能成为 Review、Issue 或 workflow command 的伪目标。
阶段评审的事实身份来自 Feature、`target_stage` 和不可变 FeatureStageRevision，而不是 synthetic phase id。
方案设计虽然折叠进 Requirement 根节点展示，其 ReviewRound 仍绑定真实
`target_type=feature + target_id=Feature.id + target_stage=design`，不得改绑到 Requirement 或根节点。
Requirement 根节点的 `detailTarget` 指向真实 Requirement，并在 Drawer 中列出逐 Feature design Gate；每条
Feature 分支的功能点、编码、测试和验收节点都以真实 Feature 为聚合 `detailTarget`，Drawer 必须列出该
Feature 的全部 Agent 工作项和证据链。禁止选择 `featureTasks[0]` 或任意首个 Task 作为阶段详情代理；只有
用户从聚合列表明确选择某个 Task 后，才进入该 Task 的独立证据详情。CanvasNode 可以保存其坐标和折叠
状态，但不能替代任何业务边。

持久化 Canvas 投影的缓存身份是 `(project_graph_revision, projection_version)` 二元组：业务事实变化只推进
项目图 revision，投影算法语义变化只推进代码级 projection version。任一不匹配都必须在读取时加锁重物化，
并保留锁定节点的已有坐标；当投影版本删除或合并阶段列时，只能自动迁移或重新计算未锁定坐标，不能
留下废弃空列。已锁定坐标如确需迁移，必须由用户显式保存新布局或由有审计记录的专用迁移执行，不得在
常规投影刷新中静默解锁。不得为了刷新展示缓存伪造业务事实变化，也不得让部署后的旧物化结果无限存活。
当前五阶段层级、Issue 精确归属、完整 acceptance Gate 和多 Requirement 根节点布局语义对应
`CANVAS_PROJECTION_VERSION=3`；部署后旧版本 Canvas 必须在首次读取时重物化为 v3。

CanvasNode 使用 `position_locked` 区分自动坐标与用户坐标。未拖拽节点保持 `false`，新增 Feature 或投影
刷新时按完整泳道自动重排并让未锁定 Requirement 根节点垂直居中；节点坐标 PATCH 或保存整张布局后置为
`true`，后续常规投影刷新必须原样保留。位置锁只保护视图坐标，不影响业务事实、状态或边。
项目总览存在多个 Requirement 时，各未锁定根节点先以所属分支的理想中点为目标，再按稳定顺序执行带
一个泳道节距最小间隔的单调投影；即使多个需求的理想中点相同也不得重叠，重复物化必须得到相同坐标。

### 5.2 问题视图

按 Issue 和关联事实展开失败、阻塞、冲突和过期上下文：

- 测试失败；
- 评审失败；
- 阻塞；
- 冲突；
- 过期上下文。

### 5.3 任务依赖视图

展示 TaskContract、ImpactArea、依赖和阻塞关系。该专项视图可逐项展示 Task 节点，但入口和队列统一
称“Agent 工作池”，避免与 Feature/功能点混淆。

### 5.4 测试覆盖视图

展示验收标准到 TestCase、TestRun、ChangeSet 的覆盖关系。该审计视图允许一个用例一个节点；切回
主流程时必须重新聚合为每个功能点一个“测试用例”阶段节点。

### 5.5 Agent 工作视图

展示不同 Agent 当前可领取、已领取、处理中、阻塞和已提交的 Agent 工作项，以及租约、上下文快照和
所属需求/功能点/阶段。

测试与验收工种必须继续按 `assignmentKind` 区分事实目标：`task_test`、`task_complete` 指向 Task，
`verification_stage_close`、`acceptance_stage_close` 指向 Feature。四类工作占用是执行回执，不增加主流程
节点，也不替代 ReviewRound、阶段批准或 `complete_task`。固定编排为 Task 测试领域证据全部满足且没有
active 测试占用后收口 verification，独立批准且没有 active verification 收口占用后收口 acceptance，
再经独立批准且没有 active acceptance 收口占用后逐 Task 完成。领域 evidence 是阶段放行事实源；
`completed` assignment 历史不是业务门禁，释放或过期的占用也不能永久阻塞后续阶段。

### 5.6 评审与变更追溯视图

展示 Review 的目标版本和轮次、Issue 的修复/验证证据，以及 Contract Baseline、ChangeSet、Commit、
PR/MR 和 ChangeRequest 的完整追溯链。该视图用于审计，不改变默认主流程节点集合。

## 6. 图谱查询能力

建议提供 Graph API：

```http
GET /api/v1/graph/requirements/{requirementId}
GET /api/v1/graph/tasks/{taskId}
GET /api/v1/graph/projects/{projectId}/issues
GET /api/v1/graph/projects/{projectId}/conflicts
```

## 7. 图谱一致性规则

- 需求删除后，图谱关系软删除；
- 任务完成前，不允许删除必要测试用例；
- Contract 冻结后生成绑定不可变 Revision/content hash 的 Baseline；任务只记录 `contractBaselineId`，不保存裸 version；
- ChangeRequest 接受后，需要生成影响边；
- Issue 关闭必须记录验证证据；
- CanvasEdge 不能替代图谱业务边；
- 主流程投影节点的增删不得级联增删 canonical facts；
- 新增 TestCase、TestRun、Review、Issue 或 ChangeSet 不得增加主流程节点数量；
- Review 打回必须保持原阶段投影节点身份和坐标，仅更新状态、轮次、问题摘要与时间线。
