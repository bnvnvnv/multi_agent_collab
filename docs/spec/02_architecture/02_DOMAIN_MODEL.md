# 领域模型设计

版本：v0.4

## 1. 核心领域对象

```text
Account
APIKey
AgentIdentity
Project
ProjectMember
Repository

Requirement
Feature
DesignDoc
APIContract
DataContract
PageContract
JobContract
IntegrationContract
TaskContract

ImpactArea
TaskDependency
ContextSnapshot
TaskLease
WorkAssignment

ChangeSet
CommitRecord
PullRequestRecord

TestPlan
TestCase
TestRun
TestEvidence
TestDataSnapshot
TestEnvironment
ReproductionPackage

Review
ReviewRound
WorkflowStageRevision
Issue
ChangeRequest
DecisionRecord

CanvasNode
CanvasEdge
CanvasView
TimelineEvent
```

## 2. 对象关系

```mermaid
erDiagram
    ACCOUNT ||--o{ API_KEY : owns
    ACCOUNT ||--o{ AGENT_IDENTITY : owns
    PROJECT ||--o{ PROJECT_MEMBER : has
    ACCOUNT ||--o{ PROJECT_MEMBER : joins

    PROJECT ||--o{ REPOSITORY : contains
    PROJECT ||--o{ REQUIREMENT : contains
    REQUIREMENT }o--o{ REPOSITORY : relates_to
    REQUIREMENT ||--o{ FEATURE : has
    FEATURE ||--o{ DESIGN_DOC : has
    DESIGN_DOC ||--o{ API_CONTRACT : defines
    DESIGN_DOC ||--o{ DATA_CONTRACT : defines
    DESIGN_DOC ||--o{ PAGE_CONTRACT : defines
    DESIGN_DOC ||--o{ JOB_CONTRACT : defines
    DESIGN_DOC ||--o{ INTEGRATION_CONTRACT : defines
    FEATURE ||--o{ TASK_CONTRACT : has

    TASK_CONTRACT ||--o{ IMPACT_AREA : declares
    TASK_CONTRACT ||--o{ TASK_DEPENDENCY : has
    TASK_CONTRACT ||--o{ TASK_LEASE : claimed_by
    TASK_CONTRACT ||--o{ CONTEXT_SNAPSHOT : based_on

    TASK_CONTRACT ||--o{ CHANGESET : has
    CHANGESET ||--o{ COMMIT_RECORD : has
    CHANGESET ||--o{ PULL_REQUEST_RECORD : has

    TASK_CONTRACT ||--o{ TEST_CASE : has
    TEST_CASE ||--o{ TEST_RUN : has
    TEST_RUN ||--o{ TEST_EVIDENCE : has

    REQUIREMENT ||--o{ REVIEW : reviewed_by
    DESIGN_DOC ||--o{ REVIEW : reviewed_by
    TASK_CONTRACT ||--o{ REVIEW : reviewed_by
    CHANGESET ||--o{ REVIEW : reviewed_by
    TEST_RUN ||--o{ REVIEW : reviewed_by

    ISSUE }o--|| TASK_CONTRACT : relates_to
    CHANGE_REQUEST }o--|| REQUIREMENT : affects
    DECISION_RECORD }o--|| PROJECT : belongs_to

    PROJECT ||--o{ CANVAS_NODE : has
    PROJECT ||--o{ CANVAS_EDGE : has
    PROJECT ||--o{ CANVAS_VIEW : has
    PROJECT ||--o{ TIMELINE_EVENT : has
```

说明：

- REQUIREMENT 与 REPOSITORY 为多对多关系：一个需求可以关联多个仓库，一个仓库可以服务多个需求；
- ISSUE 与 CHANGE_REQUEST 的关联已放宽为多态关联，通过 `target_type + target_id` 可指向任意核心对象（需求、功能点、设计、契约、任务、ChangeSet、TestRun 等）。ER 图中的 `ISSUE → TASK_CONTRACT`、`CHANGE_REQUEST → REQUIREMENT` 仅为最常见关联的示意，不是唯一取值。
- Requirement analysis/design/split 和逐 Task development/verification/acceptance 使用
  WorkflowStageRevision 保存不可变快照；ReviewRound 固定真实 scope、stage 和 Revision，Review 只在该
  Round 内追加结论。Feature 是 design 的结构化产物，不是主画布阶段对象。
- WorkAssignment 表示 Agent 对非开发执行工作或评审轮次的 TTL 占用；代码编写仍由 TaskLease 独占。两者
  都不是节点审核状态，completed 回执也不能替代 ReviewRound 的 approved 结论。

## 3. 身份模型

### Account

人类账户。用于登录系统、创建项目、管理 API Key。

### APIKey

Agent 调用系统的凭证。Key 只保存哈希。

### AgentIdentity

具体 Agent 身份。例如：

```json
{
  "name": "local-dev-agent",
  "role": "developer",
  "version": "0.3.1",
  "workspace": "/Users/dev/order-service"
}
```

### 为什么不能只用 API Key

API Key 是凭证，不是具体工作者。一个用户可能创建多个 Key，一个 Key 可能被不同本地 Agent 使用。因此审计记录应同时保存：

- account_id；
- api_key_id；
- agent_identity_id；
- agent_name；
- agent_role；
- request_id。

## 4. 文档对象模型

需求、功能点、设计、任务都属于“版本化文档对象”。

公共字段：

```text
id
project_id
title
summary
markdown
structured_json
status
version
created_by_account_id
created_by_api_key_id
created_by_agent_id
updated_by_account_id
updated_at
deleted_at
```

每次修改必须生成版本记录。

字段命名说明：公共字段统一使用 `created_by_api_key_id`（旧名 `created_by_key_id` 已废弃），与 actor 三元组 `account_id + api_key_id + agent_identity_id` 对齐。

## 5. 契约模型

契约是并行开发的稳定边界。

### API Contract

表示接口输入输出和错误码。

### Data Contract

表示表结构、字段、索引、迁移。

### Page Contract

表示页面路由、组件、交互、接口依赖。

### Job Contract

表示定时任务、触发方式、幂等要求、重试策略。

### Integration Contract

表示与外部系统/第三方服务的集成边界：对接协议、认证方式、调用配额、超时与降级策略、回调约定。契约类型共五种：api / data / page / job / integration。

契约状态（唯一真源见 04_STATUS_MACHINES.md）：

```text
draft
reviewing
changes_requested
approved
frozen
change_pending
deprecated
```

## 6. 任务契约模型

命名说明：数据库表名 `tasks`、API 对象 `Task`、领域概念 `TaskContract` 是同一对象的三个名字，全文档包内同义，可互换使用。

任务契约必须包含：

```text
goal
boundary.in_scope
boundary.out_of_scope
impact_areas
dependencies
required_contracts
completion_criteria
test_requirements
deliverables
```

落库说明：`test_requirements` 与 `deliverables` 以 JSON 形式存储在 `tasks` 表的 `test_requirements_json`、`deliverables_json` 字段中。

任务契约是 Agent 开发的工作边界。

## 7. 证据模型

系统判断完成不能依靠口头说明，必须依赖证据：

- ChangeSet；
- CommitRecord；
- PullRequestRecord；
- TestRun；
- TestEvidence；
- Review；
- ReviewRound 及其绑定的不可变 WorkflowStageRevision；
- Issue closure。

## 8. 时间线模型

所有关键操作必须写入 TimelineEvent：

- 创建；
- 修改；
- 提交评审；
- 通过；
- 打回；
- 冻结；
- 领取；
- 提交 ChangeSet；
- 测试通过/失败；
- 评审通过/失败；
- 创建 Issue；
- 关闭 Issue；
- 状态变化。

## 9. 画布模型

CanvasNode 和 CanvasEdge 是视图对象，不是核心业务关系。删除画布节点不应删除底层业务对象，除非用户明确执行业务删除。

### CanvasView

CanvasView 表示一个已保存的画布视图配置，包括：

```text
id
project_id
name
center_node_id
filter_json
layout_json
viewport_json
created_by_account_id
```

用于保存/切换"单需求视图、问题视图、任务依赖视图"等投影视图（见 03_COLLABORATION_GRAPH.md）。

### CanvasNode

CanvasNode 保存投影实体在单个 CanvasView 中的显示状态：

```text
canvas_view_id
entity_type + entity_id
x + y
position_locked
width + height
collapsed
visual_status
z_index
style_json
```

`position_locked=false` 表示坐标归自动投影所有，可在新增 Task 分支时随完整泳道重排；节点拖拽 PATCH 或
保存布局后置为 `true`，后续常规投影刷新保留坐标。该字段不改变实体、业务边或阶段 Gate。

## 10. 测试数据与环境对象

以下对象属于测试数据与环境子系统的正式领域对象，与第 7 节证据模型共同构成完整的测试证据链（详细设计见来源文档）：

| 对象 | 来源文档 | 说明 |
|---|---|---|
| TestDataSnapshot | 02_architecture/10_TEST_DATA_ENVIRONMENT_DESIGN.md | 测试数据快照，支持失败复现 |
| TestEnvironment | 02_architecture/10_TEST_DATA_ENVIRONMENT_DESIGN.md | 测试环境定义与生命周期 |
| ReproductionPackage | 02_architecture/10_TEST_DATA_ENVIRONMENT_DESIGN.md | 失败复现包（环境 + 数据 + 步骤） |

与 TestRun / TestEvidence 的关系：

- 每次 TestRun 在指定的 TestEnvironment 中执行，并可绑定其使用的 TestDataSnapshot；
- TestRun 失败时生成 ReproductionPackage（环境定义 + 数据快照 + 复现步骤），作为 TestEvidence 的组成部分，保证失败可复现、证据可追溯。

多组织/多租户为明确非目标，本领域模型不包含 Organization 对象；隔离边界为项目（Project）+ 账户权限。
