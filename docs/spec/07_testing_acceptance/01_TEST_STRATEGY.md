# 测试策略

版本：v0.5

> 声明：本系统一次交付完整端到端系统，验收采用全功能一次验收口径，无 MVP 分期裁剪。测试项上的 P0/P1 标签仅表示执行优先顺序，全部为交付必测项。

## 1. 测试目标

验证系统是否真正支持多 Agent 并行研发闭环，而不是只验证 CRUD。

重点验证：

- 需求、功能点、设计、任务的一致性；
- 状态机；
- API Key 权限；
- Context Package；
- ChangeSet；
- 测试和评审证据；
- Issue；
- 画布状态；
- 时间线；
- 幂等；
- 版本冲突；
- 冲突检测；
- Q 版小人四态动画（idle/busy/error/celebrate 与节点状态绑定）；
- 人类多人实时协作（在线用户列表、软锁、拖拽同步、SSE stream token 鉴权）；
- 测试数据与环境子系统（环境领取、一次性凭证、快照应用、租约回收）；
- 任务拆分建议引擎。

## 2. 测试分层

### 2.1 单元测试

覆盖：

- 状态机；
- 完成检查；
- 权限判断；
- 版本冲突；
- 冲突检测；
- Context stale 判断；
- 需求/任务状态汇总。

### 2.2 API 集成测试

覆盖：

- 身份认证；
- CRUD；
- workflow command；
- 错误码；
- 幂等；
- Timeline；
- Audit。

### 2.3 E2E 测试

覆盖完整流程：

```text
Requirement -> Analysis Review -> Design Review（Feature 为设计产物）-> Split Review
 -> N Task branches -> Development Review -> Task Test Review -> Task Acceptance Review approved（atomic done）
```

### 2.4 前端测试

覆盖：

- 单需求画布加载；
- `3 + 3N` 节点、`2 + 3N` 主边及每 Task 一对一交付泳道；
- 前序 current-approved 后首次派生；已派生节点遇上游 stale 时保留并 blocked/context_stale；
- 四态审核与 active execution 正交、下游不回染；
- Requirement 分析/设计/拆分 Drawer 和 Task 代码编写/测试/验收 Drawer；
- Feature 仅为设计产物、每 Task 多 TestCase 不增加主画布节点；
- Markdown 编辑；
- 红色节点问题查看；
- Q 版小人动画与节点状态绑定（含视口外暂停）；
- 多人协作呈现（在线用户列表、软锁徽标、节点位置同步）；
- 未锁定节点自动重排/公共链居中，以及拖拽与保存布局后位置锁持久化。

## 3. 测试数据

使用 `06_SAMPLE_TEST_DATA.json`。

核心示例：订单支付支持优惠券抵扣。

## 4. 必测场景

### TS-001 正常完成链路

一个需求完成分析、设计和拆分评审，设计产出功能点，拆分产出一个 Task；Task 代码编写、测试和验收均通过，
任务和需求完成。

### TS-002 测试失败链路

测试失败后：

- 生成 Issue；
- 任务变 test_failed；
- 画布节点变红；
- acceptance 批准门禁失败，Task 不进入 done；
- 修复后通过。

### TS-003 评审失败链路

代码评审 changes_requested 后：

- 生成 Issue；
- 任务变 review_failed；
- acceptance 批准门禁失败，Task 不进入 done；
- 新 ChangeSet 修复后通过。

### TS-004 版本冲突

两个 Agent 同时修改任务：

- 第一个成功；
- 第二个因 version 旧返回 VERSION_CONFLICT。

### TS-005 上下文过期

Agent 获取 Context 后，Contract 发生变更：

- 旧 snapshot stale；
- 提交 ChangeSet 返回 CONTEXT_SNAPSHOT_STALE 或标记 stale；
- 相关任务提示重新获取上下文。

### TS-006 冲突检测

两个 active task 修改同一 API 或 Table：

- 检测冲突；
- 生成 Issue 或 warning；
- 画布显示橙色/红色。

### TS-007 幂等

同一个 Idempotency-Key 重复创建需求：

- 返回同一 requirement；
- 不重复创建；
- 只记录合理时间线。

## 5. 验收测试运行建议

```text
docker compose up -d
run migrations
seed test data
run unit tests
run api tests
run e2e tests
generate acceptance report
```

## 6. 质量门槛

交付验收采用全功能一次验收口径，必须：

- 全部 API 测试通过（P0/P1 仅为执行顺序，均为必测）；
- 状态机测试通过；
- 全部 9 条 E2E 场景通过；
- 没有高危安全问题；
- 任务完成规则不可绕过。
