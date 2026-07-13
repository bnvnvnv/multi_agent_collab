# 实施路线图

> 版本：v0.3

## 1. 总体路线

本计划面向完整端到端系统一次交付。Phase 1~6 仅表示工程依赖顺序，不表示交付取舍：所有 Phase 均属于交付范围。

```text
Phase 1 工程骨架
Phase 2 协作事实源与权限
Phase 3 工作流闭环与 Agent Context
Phase 4 画布与前端体验
Phase 5 并行协作与支撑子系统
Phase 6 工程化验收
```

## 2. Phase 1：工程骨架

交付：

- 后端项目初始化；
- 前端项目初始化；
- PostgreSQL；
- Docker Compose；
- OpenAPI 代码生成或校验；
- 测试框架；
- CI；
- 基础 lint。

完成标准：

- 本地一键启动；
- health check 通过；
- 测试命令可运行；
- 数据库迁移可执行。

## 3. Phase 2：协作事实源与权限

交付：

- Account；
- API Key；
- AgentIdentity；
- Agent RBAC 三层判定链中间件：API Key scope → ProjectMember 项目角色 → AgentRole 业务规则，任一层拒绝即拒绝（见 `02_architecture/06_SECURITY_AND_PERMISSION_MODEL.md`、`02_architecture/11_AGENT_IDENTITY_PERMISSION_DESIGN.md`）；
- Project；
- Repository；
- Requirement；
- Feature；
- DesignDoc；
- Contract；
- Task；
- Timeline。

完成标准：

- CRUD 可用；
- 版本可用；
- 关联关系可用；
- 时间线记录创建和修改；
- 三层权限判定链在所有业务端点生效，跨项目读取被拒绝。

## 4. Phase 3：工作流闭环与 Agent Context

交付：

- submit review；
- approve；
- request changes；
- freeze contract；
- claim task；
- submit changeset；
- submit test case；
- submit test run；
- acceptance 独立批准时原子完成 Task；
- Issue 自动生成；
- 状态自动计算；
- Context Package；
- Context Snapshot；
- Next Actions；
- Claimable Tasks；
- 上下文过期检测。

完成标准：

- 任务不能直接 done；
- 测试失败变红；
- 评审失败生成 Issue；
- 所有关键状态进入时间线；
- Agent 可通过一个接口获取开发所需上下文；
- 提交 ChangeSet 必须带 contextSnapshotId；
- Contract 变化可标记相关 snapshot stale。

## 5. Phase 4：画布与前端体验

交付：

- CanvasNode；
- CanvasEdge；
- 单需求图谱；
- 节点状态颜色；
- 节点详情抽屉；
- Markdown 渲染；
- 时间线；
- 节点拖拽保存；
- Q 版小人四态动画：idle / busy / error / celebrate 四态与节点/任务状态绑定切换（见 `04_frontend/03_NODE_VISUAL_SPEC.md`）；
- 人类多人实时协作：SSE stream token 换取一次性令牌、在线用户列表、文档编辑软锁、画布拖拽同步（last-write-wins，见 `02_architecture/08_REALTIME_COLLABORATION_DESIGN.md`）；
- 自动布局优化；
- 风险节点聚合；
- 搜索过滤；
- Agent 工作统计。

完成标准：

- 可以看一个需求完整链路；
- 红色节点能查看失败原因；
- 节点状态与后端一致；
- Q 版小人动画随状态正确切换；
- 两个浏览器会话可实时看到彼此的在线状态、编辑软锁和节点位置。

## 6. Phase 5：并行协作与支撑子系统

交付：

- 任务租约；
- ImpactArea；
- 冲突检测与冲突视图：影响范围冲突检测、`conflicts` 落库与冲突查询视图（EPIC-010）；
- Change Request：冻结对象变更走 create → analyze → accept/reject → implement → close 全链路（TASK-091）；
- 任务拆分建议引擎：拆分建议、复杂度评估、优先级排序、依赖分析与拆分质量检查（见 `02_architecture/09_TASK_SPLITTING_DESIGN.md`）；
- 测试数据与环境子系统：数据快照、环境池租用、一次性凭证、复现包（见 `02_architecture/10_TEST_DATA_ENVIRONMENT_DESIGN.md`）；
- SSE/WebSocket 事件推送覆盖任务与冲突事件；
- Agent 活动视图。

完成标准：

- 同一 API/Table 冲突能被检测；
- 过期上下文能提示；
- 画布实时刷新；
- 拆分建议可生成并通过拆分质量检查；
- 测试环境可租用、凭证一次性下发、失败测试可用复现包复现。

## 7. Phase 6：工程化验收

交付：

- 单元测试；
- API 测试；
- 状态机测试；
- E2E 测试；
- 验收报告。

完成标准：

- `07_testing_acceptance/05_ENGINEERING_ACCEPTANCE_CHECKLIST.md` 通过。

## 8. 最终交付声明

最终交付 = 全功能验收：Phase 1~6 的全部交付项均为正式交付范围，不存在"后续迭代再做"的裁剪项；验收以完整端到端系统为口径，任何 Phase 的交付项未完成均不得视为交付完成。
