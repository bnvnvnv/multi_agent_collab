# 系统总体架构设计

版本：v0.3

## 1. 架构目标

系统架构需要同时服务两个入口：

- 人类用户的 Web UI；
- 本地/线下 Agent 的 API 和 Skill。

架构必须满足：

- 结构化事实源；
- 状态机驱动流程；
- 审计和时间线；
- 可扩展的 Agent 协作；
- 无限画布可视化；
- 工程化测试和验收。

## 2. 总体架构图

```mermaid
flowchart LR
    U[人类用户 Web UI] --> GW[API Gateway / Backend API]
    A[本地 Agent Skill] --> GW

    GW --> AUTH[Auth & API Key Service]
    GW --> CORE[Collaboration Core Service]
    GW --> AGENT[Agent Context Service]
    GW --> CANVAS[Canvas Service]

    CORE --> REQ[Requirement Service]
    CORE --> FEAT[Feature Service]
    CORE --> DESIGN[Design & Contract Service]
    CORE --> TASK[Task Workflow Service]
    CORE --> CHANGE[ChangeSet Service]
    CORE --> TEST[Test Service]
    CORE --> REVIEW[Review & Issue Service]
    CORE --> TIMELINE[Timeline Service]

    AUTH --> DB[(PostgreSQL)]
    REQ --> DB
    FEAT --> DB
    DESIGN --> DB
    TASK --> DB
    CHANGE --> DB
    TEST --> DB
    REVIEW --> DB
    TIMELINE --> DB
    CANVAS --> DB

    CORE --> EVENT[Event Bus]
    EVENT --> REALTIME[SSE / WebSocket]
    REALTIME --> U

    CORE --> FILES[(Object Storage 可选)]
```

说明：TEST（Test Service）包含测试数据与环境子系统（TestEnvironment / TestDataSnapshot / ReproductionPackage，见 10_TEST_DATA_ENVIRONMENT_DESIGN.md）；冲突检测归属 AGENT（Agent Context Service，Agent 协作层，见 3.4 节）。

## 3. 架构分层

### 3.1 接入层

职责：

- REST API；
- API Key 鉴权；
- 请求幂等；
- 请求追踪；
- 统一错误响应；
- OpenAPI 对齐。

### 3.2 业务事实层

职责：

- 需求；
- 功能点；
- 设计；
- 契约；
- 任务；
- ChangeSet；
- 测试；
- 测试数据与环境（TestDataSnapshot / TestEnvironment / ReproductionPackage）；
- 评审；
- Issue；
- Change Request；
- Decision；
- Timeline。

### 3.3 工作流层

职责：

- 状态机；
- 工作流命令；
- 准入检查；
- 完成检查；
- 事件发布；
- 业务规则校验。

### 3.4 Agent 协作层

职责：

- Context Package；
- next actions；
- 可领取任务；
- 任务租约；
- 上下文快照；
- 冲突检测；
- Skill 支持。

### 3.5 可视化层

职责：

- CanvasNode；
- CanvasEdge；
- 布局；
- 节点状态；
- Q 版状态表达；
- 画布过滤；
- 实时刷新。

## 4. 推荐部署拓扑

### 4.1 单机/本地部署

```text
frontend
backend
postgres
redis optional
```

使用 Docker Compose 启动。

### 4.2 团队部署

```text
Nginx / Gateway
  -> backend replicas
  -> postgres primary
  -> redis
  -> object storage optional
  -> websocket/sse channel
```

## 5. 数据流

### 5.1 创建需求

```text
Agent Skill
 -> POST /requirements
 -> Auth
 -> Requirement Service
 -> DB transaction
 -> create requirement
 -> create version
 -> create canvas node
 -> create timeline event
 -> publish requirement.created
```

### 5.2 提交 ChangeSet

```text
Agent Skill
 -> POST /tasks/{id}/changesets
 -> Auth
 -> Task Workflow Service
 -> check task claimed
 -> check context snapshot
 -> save changeset
 -> save commits
 -> update task status
 -> create timeline
 -> publish changeset.submitted
```

### 5.3 测试失败

```text
Test Agent
 -> POST /tasks/{id}/test-runs
 -> Test Service
 -> save test run
 -> if failed create issue
 -> update task status to test_failed
 -> update canvas status red
 -> create timeline
 -> publish test.failed
```

## 6. 数据一致性策略

- 写操作使用数据库事务；
- 业务对象和时间线必须同事务写入；
- 事件可以采用 outbox pattern；
- 创建类接口支持幂等；
- 状态流转由服务端计算；
- 文档更新使用乐观锁版本号。

## 7. 可扩展点

- Git 平台集成；
- 代码仓库索引；
- 自动影响面识别；
- 自动生成测试；
- Agent 调度器；
- 插件化画布节点；
- Webhook。

说明：多组织/多租户、配额计费、企业 SSO、RLS 行级隔离为明确非目标，不在系统设计范围内；单套部署 = 单团队空间，隔离边界为项目 + 账户权限。
