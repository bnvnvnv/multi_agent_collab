# 范围与交付计划

版本：v0.3

本系统按"一次交付完整端到端系统"定位交付。不存在功能分期裁剪：下文的实施阶段（Phase）只表示工程上的先后依赖，每个阶段的产物都属于最终交付，最终验收 = 全部功能通过。

## 1. 交付范围（全功能清单）

### 1.1 核心主链路

系统必须覆盖以下主链路：

```text
需求分析 -> 对抗评审
 -> 需求设计（DesignDoc / Contract / Feature 产物）-> 对抗评审
 -> 任务拆分（TaskContract / Feature 覆盖 / 验收标准）-> 对抗评审
 -> N 个 Task 分支
    -> 代码编写 -> 对抗评审
    -> 测试（每 Task 一个节点、多个 TestCase）-> 对抗评审
    -> 验收 -> 对抗评审 -> Task 完成
 -> 全部 Task 完成后 Requirement 完成
```

### 1.2 全功能清单

以下功能全部属于正式交付范围：

- 协作事实源：Account / API Key / Agent Identity、Project / Repository、Requirement、Feature、DesignDoc、Contract、TaskContract、Timeline、Review，结构化 Markdown + JSON 保存；
- Agent 角色权限（RBAC）：Agent Identity 与角色绑定、按角色约束可执行操作、全部 API 行为审计；
- 工作流闭环：submit review、approve / request changes、freeze contract、claim task、submit changeset、submit test case、submit test run、acceptance 批准原子完成 Task、自动状态计算、Issue 生成、Context Package；
- 任务拆分建议引擎：在需求设计当前批准后，从结构化设计/有效 Contract 生成开发 Task 草案，由拆分 Agent
  映射到一个或多个 Feature，并把测试要求固化在同一 Task 中；
- 测试数据与环境子系统：测试环境登记与领取、测试数据集管理、测试证据与环境绑定；
- 无限画布：单需求图谱、节点展开/收起、Markdown 渲染、详情抽屉、状态颜色、时间线展示、手动拖拽保存、自动布局；
- 并行协作：任务租约、影响范围声明、上下文快照、过期上下文提示、SSE/WebSocket 实时刷新；
- 冲突检测与冲突视图：影响范围交叉检测、冲突提示、冲突集中查看视图；
- Change Request 变更链路：冻结对象变更申请、影响分析、接受/拒绝、后续处理任务生成；
- 人类多人实时协作：在线列表、编辑软锁、画布拖拽同步；
- Q 版小人完整动画体系：idle / busy / error / celebrate 四态动画，与节点/任务状态绑定切换；
- 体验完整化：风险节点聚合、Agent 在线状态、项目统计、搜索过滤、依赖视图、测试覆盖视图。

## 2. 非目标

以下内容本系统不做（直接从范围移除，不是"暂不做"）：

- Organization 多租户 / 组织层级；
- 配额与计费；
- 企业 SSO；
- RLS 行级隔离；
- 自动生成完整应用代码；
- 完整 IM 聊天系统；
- 自动部署到生产。

单套部署 = 单团队空间。隔离边界 = 项目 + 账户权限。

## 3. 实施阶段 Phase 1~6

阶段划分只表示工程上的先后依赖顺序，每个阶段的产物都属于最终交付的一部分。

### Phase 1：工程骨架

目标：建立项目工程和开发基线。属于最终交付的一部分。

交付：

- 后端工程；
- 前端工程；
- 数据库迁移；
- OpenAPI 文档；
- 单元测试框架；
- CI 基础检查；
- Docker Compose 本地环境。

### Phase 2：协作事实源与权限

目标：核心数据可创建、查询、关联和审计，Agent 身份与权限可控。属于最终交付的一部分。

交付：

- Account / API Key；
- Project / Repository；
- Requirement；
- Feature；
- DesignDoc；
- Contract；
- TaskContract；
- Timeline；
- Review；
- API Key 鉴权；
- Agent 角色权限（RBAC）：角色定义、Agent Identity 与角色绑定、按角色约束操作；
- 结构化 Markdown + JSON 保存。

### Phase 3：工作流闭环

目标：状态机和 Agent 协作可用，测试链路有真实环境支撑。属于最终交付的一部分。

交付：

- submit review；
- approve / request changes；
- freeze contract；
- claim task；
- submit changeset；
- submit test case；
- submit test run；
- acceptance 独立批准时原子完成 Task；
- 自动状态计算；
- Issue 生成；
- Context Package；
- 任务拆分建议引擎：从当前批准设计的结构化 impact/有效 Contract 生成开发 Task 草案，支持多 Feature 覆盖，
  无可靠来源时拒绝生成占位草案；
- 测试数据与环境子系统：测试环境登记与领取、测试数据集管理、测试证据与环境绑定。

### Phase 4：基础画布

目标：单需求研发图谱可视化。属于最终交付的一部分。

交付：

- CanvasNode / CanvasEdge；
- 单需求画布；
- 节点展开/收起；
- Markdown 渲染；
- 详情抽屉；
- 状态颜色；
- 时间线展示；
- 手动拖拽保存；
- 自动布局基础版。

### Phase 5：并行协作与变更链路

目标：多 Agent 与多人并行协作安全可控。属于最终交付的一部分。

交付：

- 任务租约；
- 影响范围声明；
- 冲突检测与冲突视图：影响范围交叉检测、冲突提示、冲突集中查看；
- 上下文快照；
- Change Request 变更链路：变更申请、影响分析、接受/拒绝、后续处理任务生成；
- 过期上下文提示；
- SSE/WebSocket 实时刷新；
- 人类多人实时协作：在线列表、编辑软锁、画布拖拽同步。

### Phase 6：可视化与体验完整化

目标：完成可视化表达和协作效率的全部交付项。属于最终交付的一部分。

交付：

- Q 版小人完整动画体系：idle / busy / error / celebrate 四态动画，与节点/任务状态绑定切换；
- 风险节点聚合；
- Agent 在线状态；
- 项目统计；
- 搜索过滤；
- 依赖视图；
- 测试覆盖视图。

### 推荐实现顺序

```text
1. 数据模型和迁移
2. Auth/API Key/RBAC
3. Requirement/Feature/Design/Task CRUD
4. Timeline
5. Review 和状态机
6. Agent Context Package
7. ChangeSet/Test/Issue/测试环境子系统
8. 画布节点和连线
9. 前端基础页面
10. 冲突检测/Change Request/多人实时协作
11. Q 版动画与体验完整化
12. E2E 全量验收测试
```

## 4. 最终验收口径

最终验收以全功能为准：所有 Phase 的交付项全部实现并通过验收测试，系统才算完成。不存在"先验收部分功能"的口径。

验收标准以下列文档为唯一依据：

- `07_testing_acceptance/01_TEST_STRATEGY.md`
- `07_testing_acceptance/02_ACCEPTANCE_CRITERIA.md`
- `07_testing_acceptance/03_E2E_SCENARIOS.md`
- `07_testing_acceptance/05_ENGINEERING_ACCEPTANCE_CHECKLIST.md`
