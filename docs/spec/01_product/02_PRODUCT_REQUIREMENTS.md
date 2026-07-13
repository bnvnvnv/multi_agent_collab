# 产品需求文档 PRD

版本：v0.3

## 1. 需求目标

建设一套多 Agent 协作开发系统，使本地 Agents、测试 Agents、评审 Agents 和人类用户围绕同一套结构化事实源协作，完成需求到交付的闭环。

## 2. 核心能力

### 2.1 项目与身份管理

系统必须支持：

- 多账户；
- 多项目；
- 项目成员；
- API Key 创建、禁用、过期、权限范围；
- Agent Identity；
- 所有 API 行为审计。

API 调用时必须能识别：

```text
Account -> API Key -> Agent Identity -> Action
```

### 2.2 需求管理

需求必须支持：

- 创建；
- 编辑；
- 删除；
- Markdown 渲染；
- 结构化字段；
- 版本历史；
- 关联仓库；
- 关联功能点；
- 评审；
- 状态流转；
- 时间线。

需求文档必须包含：

- 背景；
- 目标；
- 范围；
- 非目标；
- 用户故事；
- 验收标准；
- 风险；
- 未决问题。

### 2.3 功能点管理

功能点是需求设计阶段产出的版本化结构化能力清单，用于连接验收标准与后续 Task 覆盖。它不是设计前置
步骤，也不是主画布节点。

功能点必须支持：

- 由当前需求设计 Revision 产出；
- 关联一个或多个需求；
- 绑定验收标准；
- 关联设计文档；
- 关联任务；
- 在需求设计详情中展示版本与变更；
- 版本化。

### 2.4 设计文档管理

设计文档必须支持：

- Markdown；
- 结构化 JSON；
- 版本历史；
- 评审；
- 与功能点和需求关联；
- 生成 API Contract；
- 生成 Data Contract；
- 生成 Page Contract；
- 设计冻结。

需求分析当前批准后才允许开始设计；DesignDoc、Contract 和 Feature 产物齐备后，还必须提交 Requirement
design 阶段对抗评审。只有该阶段当前批准，才允许进入任务拆分。

### 2.5 契约管理

系统必须支持以下契约：

- API Contract；
- Data Contract；
- Page Contract；
- Job Contract；
- Integration Contract。

契约类型共五种：api / data / page / job / integration，与领域模型（02_architecture/02_DOMAIN_MODEL.md 的 IntegrationContract 对象）保持一致。

契约通过评审后可以冻结。冻结后不能直接修改，必须走 Change Request。

### 2.6 任务契约管理

任务不是普通待办事项，而是任务契约。

任务必须包含：

- 目标；
- 边界；
- 影响范围；
- 输入输出；
- 依赖；
- 交付物；
- 测试要求；
- 完成标准；
- 关联需求、功能点、设计、契约。

多个 Task 必须先在唯一的任务拆分节点中形成版本化拆分方案，声明 Feature 覆盖、依赖和逐 Task 验收标准。
拆分阶段当前批准后，Task 才首次派生为代码编写分支并可被领取。

### 2.7 ChangeSet 管理

系统必须支持任务提交 ChangeSet：

- 仓库；
- 分支；
- commit 列表；
- PR/MR；
- diff summary；
- CI 状态；
- 关联任务；
- 基于哪个 Context Snapshot；
- Task development 阶段代码审核状态（可兼容投影到 ChangeSet，ChangeSet 不单独创建 ReviewRound）。

### 2.8 测试管理

系统必须支持：

- 测试计划；
- 测试用例；
- 测试执行；
- 测试证据；
- 测试失败 Issue；
- 测试用例与验收标准绑定；
- 测试执行与 ChangeSet 绑定。

### 2.9 评审管理

评审支持对象：

- Requirement 的 analysis / design / split 阶段；
- Task 的 development / verification / acceptance 阶段；
- 设计；
- 契约；
- 任务；
- ChangeSet；
- 测试结果。

评审必须绑定目标版本。

### 2.10 Issue / Blocker

测试失败、评审不通过、冲突、阻塞都应生成 Issue。Issue 必须有状态流转（唯一真源见 02_architecture/04_STATUS_MACHINES.md）：

```text
open -> fixing -> resolved -> verified -> closed
```

补充规则：

- resolved 验证不通过时回到 open（resolved -> open）；
- wont_fix / duplicate / invalid 可从 open 或 fixing 进入。

### 2.11 Change Request

需求、设计、契约、任务发生重大变更时，必须创建 Change Request，包含：

- 变更原因；
- 变更内容；
- 影响分析；
- 是否接受；
- 受影响对象；
- 后续处理任务。

### 2.12 无限画布

主工作界面是无限画布。要求：

- 单需求主流程固定为需求分析 -> 需求设计 -> 任务拆分 -> N *（Task 代码编写 -> 测试 -> 验收）；
- Feature 只作为需求设计产物，ChangeSet、TestCase、Review、Issue 只在节点详情或专项视图展开；
- 下游节点首次出现必须等待前序当前有效批准；合法派生后即使上游 stale 也保留并阻塞；
- 每个 Task 恰好一个测试节点，节点内可包含多个 TestCase/TestRun；
- 节点可折叠/展开；
- Markdown 可渲染；
- 双击可编辑；
- 节点颜色表达状态；
- Q 版小人表达 Agent 工作状态；
- 连线表达真实关系；
- 时间线可查看；
- 支持过滤、搜索、自动布局。

### 2.13 Agent Skill

必须提供本地 Agent 使用的 Skill，包含：

- 工作流程说明；
- API Client；
- 上下文获取；
- 创建和更新对象；
- 提交 ChangeSet；
- 提交测试结果；
- 提交评审；
- 处理失败；
- 禁止绕过流程的 Guardrails。

## 3. 非功能需求

- 支持至少 100 个项目；
- 单项目支持至少 500 个需求、5000 个任务；
- 单需求画布加载时间小于 3 秒；
- API P95 响应时间小于 500ms；
- 所有关键写操作支持幂等；
- 所有关键写操作写入审计日志；
- API Key 仅保存哈希；
- 支持 PostgreSQL 事务；
- 支持定期备份；
- 支持 WebSocket 或 SSE 实时刷新。

## 4. 交付批次

范围声明：批次仅表示实施顺序，三个批次全部属于正式交付范围，验收以全量为准。非目标（多租户/组织层级、配额与计费、企业 SSO、RLS 行级隔离）见 `01_product/03_SCOPE_AND_MVP_PLAN.md`，本系统不做。

### 交付批次 1

- API Key 鉴权；
- 需求/功能点/设计/任务/ChangeSet/测试/评审；
- 状态机；
- 时间线；
- Context Package；
- 基础画布；
- 验收测试。

### 交付批次 2

- 冲突检测；
- Change Request；
- 契约冻结；
- 任务领取租约；
- Issue 完整闭环；
- WebSocket 实时刷新。

### 交付批次 3

- Q 版小人完整动画体系（正式交付要求：idle / busy / error / celebrate 四态动画，与节点/任务状态绑定切换）；
- 代码仓库自动索引；
- 自动影响面分析；
- Agent 工作量统计；
- 风险预测；
- 高级自动布局。
