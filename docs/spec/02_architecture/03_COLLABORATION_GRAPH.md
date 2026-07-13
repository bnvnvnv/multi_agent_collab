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
| requirement_has_feature | requirement | feature | 需求设计产出功能点 |
| feature_has_design | feature | design_doc | 功能点关联设计依据 |
| design_defines_contract | design_doc | contract | 设计定义契约 |
| feature_has_task | feature | task | 任务覆盖并实现功能点 |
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
  ├── Analysis Revision + Review
  ├── Design Revision + Review
  │   ├── DesignDoc
  │   │   ├── APIContract
  │   │   └── DataContract
  │   ├── Feature A
  │   └── Feature B
  └── Split Revision + Review
      ├── Task A1
      │   ├── ImpactArea
      │   ├── ChangeSet
      │   │   └── Commit
      │   ├── TestCase
      │   │   └── TestRun
      │   ├── Review
      │   └── Issue
      └── Task A2
```

Feature 是需求设计阶段固化的版本化、结构化功能清单。它用于表达产品能力、验收口径以及 Task 覆盖
关系，但不是主画布节点。Task 是任务拆分阶段产出的真实开发任务，一个 Task 可以覆盖一个或多个 Feature，
一个 Feature 也可以由多个 Task 共同实现。需求分析、需求设计、任务拆分、开发、测试、验收和对抗评审
对 Agent 都是可领取的执行工作；Agent Assignment/Lease 只是执行占用，不额外生成主画布节点。

## 5. 图谱投影视图

系统应支持主流程投影和多种专项审计视图。任何投影都不得反向覆盖 canonical graph，也不得因节点聚合
丢失版本、证据、评审或问题事实。

### 5.1 单需求主流程投影

默认产品画布固定展示六个阶段：

```text
需求分析 -> 需求设计 -> 任务拆分 -> 开发任务 A -> 测试 A -> 验收 A
                                 ├-> 开发任务 B -> 测试 B -> 验收 B
                                 └-> ...
```

投影规则：

- 每个 Requirement 恰好对应一个需求分析节点、一个需求设计节点和一个任务拆分节点，三者严格一对一；
- 需求设计节点内部聚合 DesignDoc、Contract 和 Feature 清单。Feature 是该设计 Revision 的结构化产物，
  不作为主画布节点；
- 任务拆分节点内部聚合 TaskContract Revision、Task 到 Feature 的覆盖映射、依赖、影响范围和逐 Task
  验收标准；拆分通过后，每个真实 Task 生成一条独立交付分支；
- 每条交付分支严格为一个真实 `task` 代码编写节点、一个 `verification_phase` 测试节点和一个
  `acceptance_phase` 验收节点。三者使用同一 Task ID 作为业务身份并保持一对一；
- 对任务拆分当前批准后派生 N 个开发任务的完整单需求投影，可见节点数为 `3 + 3N`，`workflow_next`
  边数为 `2 + 3N`；
- 每个 Task 恰好一个测试节点。测试节点内部可聚合任意数量 required/optional TestCase、当前 ChangeSet
  对应的 TestRun 和测试 Issue，禁止一个 TestCase 生成一个主画布节点；
- ImpactArea、Contract、ChangeSet、Commit、TestCase、TestRun、Review、Issue、ChangeRequest 和 Decision
  不独立出现在主流程画布，通过节点摘要、详情或专项审计视图访问；
- 需求分析节点的 `detailTarget` 指向真实 Requirement；需求设计和任务拆分节点同样打开该 Requirement 的
  对应阶段详情；开发、测试和验收节点的 `detailTarget` 必须指向真实 Task，不能回退到 Feature 或任选
  第一个 Task；
- 每个节点携带评审轮次摘要、证据计数、Agent 工位、未关闭 Issue 和可解释 Gate；阶段状态由服务端基于
  完整 canonical facts 计算，前端不得依据懒加载子集推导；
- 下游节点首次出现必须满足前序 Review `effectiveStatus=approved && isCurrent=true`：分析批准后首次派生
  设计，设计批准后首次派生拆分，拆分批准后首次派生其 Revision 中的 Task，开发批准后首次派生该 Task
  的测试，测试批准后首次派生该 Task 的验收；
- 节点一旦合法派生就进入可追溯历史。若上游批准随后因证据变化变为 stale，已派生下游节点不得消失或
  换 ID，而应保留原坐标与四态审核生命周期，并叠加 `blocked`/`context_stale` qualifier，直到上游重新
  形成当前有效批准；
- 每个节点的审核生命周期只有四种产品状态：`available`（待领取）、`pending_review`（待审核）、`approved`
  （审核通过）、`changes_requested`（审核不通过）。Agent Assignment/Lease 的 active execution 与审核状态
  正交：执行人或审核人领取后由 `workers[].state=busy` 表达，不伪造第五种审核结论。原始 Task/evidence
  可以使用 canonical `ready`，但不得把它暴露为第五种画布审核状态；
- 每个节点可进行多轮对抗评审。评审打回、测试失败和返工只更新原节点状态、ReviewRound、Issue 与
  Timeline；整改 Agent 可重新领取原节点，完成后再次进入 `pending_review`，不得生成“打回”或“返工”节点；
- 每个节点只由自己的证据、当前 Review 真值和前序 Gate 决定状态。下游批准不能把未当前批准的上游节点
  回染为 green；历史 `latestStatus=approved` 也不能替代 `effectiveStatus=approved && isCurrent=true`；
- Stage Issue 按真实范围精确投影：`analysis/design/split` 归属于 Requirement 阶段，
  `development/verification/acceptance` 归属于 Task 阶段。Review、TestRun、CI 和 escalation Issue 跟随
  不可变目标落在原节点，不得广播到同一 Requirement 的其他 Task；
- 多轮评审必须绑定不可变阶段 Revision 或对应交付 Revision。需求设计 Review 固化 DesignDoc、Contract 和
  Feature 产物；任务拆分 Review 固化 Task Revision 及 Feature 覆盖；Task development Review 固化当前
  ChangeSet/Git/CI 证据并承担唯一代码审核，ChangeSet 自身不创建 ReviewRound；测试与验收 Review 固化当前
  Task 证据快照。历史轮次只在原节点详情内展示；
- Task 验收 Gate 必须重算完整 Task Completion Gate，至少覆盖当前有效 ChangeSet、可信 Git Verification、
  Task development 当前有效批准、required TestCase 最新执行、CI/机器验收策略、Context Snapshot、硬依赖、Issue、冲突
  和活动 Contract Baseline。全部 Task 的验收当前批准有效后，Requirement 才能完成。

合成的需求设计、任务拆分、测试和验收节点只有投影身份，不能成为 CRUD 的伪目标；命令和评审必须作用于
服务端返回的真实 Requirement/Task 及其不可变 Revision。CanvasNode 可以保存坐标、折叠和锁定状态，但
不能替代任何业务边。

持久化 Canvas 投影的缓存身份是 `(project_graph_revision, projection_version)` 二元组：业务事实变化只推进
项目图 revision，投影算法语义变化只推进代码级 projection version。任一不匹配都必须在读取时加锁重物化，
并保留锁定节点的已有坐标；当投影版本删除或合并阶段列时，只能自动迁移或重新计算未锁定坐标，不能
留下废弃空列。已锁定坐标如确需迁移，必须由用户显式保存新布局或由有审计记录的专用迁移执行，不得在
常规投影刷新中静默解锁。不得为了刷新展示缓存伪造业务事实变化，也不得让部署后的旧物化结果无限存活。
当前六阶段门禁派生、Task 分支、Issue 精确归属和完整 acceptance Gate 对应
`CANVAS_PROJECTION_VERSION=5`；部署后旧投影必须在首次读取时重物化为 v5。

CanvasNode 使用 `position_locked` 区分自动坐标与用户坐标。未拖拽节点保持 `false`，新 Task 分支首次派生或
投影刷新时按完整泳道自动重排并让未锁定三节点 Requirement 链垂直居中；节点坐标 PATCH 或保存整张布局后置为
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

展示 TaskContract、ImpactArea、依赖和阻塞关系。Task 已是主画布中的真实代码编写节点；专项视图进一步展开
契约版本、资源影响与跨 Task 关系。Agent 对任一阶段领取的是“Agent 工作项”，避免与开发 Task 混淆。

### 5.4 测试覆盖视图

展示验收标准到 TestCase、TestRun、ChangeSet 的覆盖关系。该审计视图允许一个用例一个节点；切回
主流程时必须重新聚合为每个 Task 一个测试阶段节点。

### 5.5 Agent 工作视图

展示不同 Agent 当前可领取、已领取、处理中、阻塞和已提交的 Agent 工作项，以及租约、上下文快照和
所属需求、阶段和真实开发 Task。

需求分析、需求设计、任务拆分、开发、测试、验收与对抗评审都可进入 Agent 工作池。工作占用是执行回执，
不增加主流程节点，也不替代 ReviewRound 或阶段批准。测试 assignment 指向 Task 测试节点，验收 assignment
指向同一 Task 的验收节点；完成、释放或过期只改变 active execution，不直接改写四态审核结论。领域
evidence 和当前有效批准才是下游首次派生及最终完成的事实源。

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
