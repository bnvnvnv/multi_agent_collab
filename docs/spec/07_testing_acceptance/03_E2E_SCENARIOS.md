# 端到端验收场景

版本：v0.3

> 声明：以下 9 个场景全部为交付必测项，无可选或后置场景。

## 场景 1：正常开发完成

### 目标

验证需求到任务完成的完整闭环。

### 步骤

1. 创建项目。
2. 创建仓库 order-service。
3. 创建需求“订单支付支持优惠券抵扣”。
4. 提交 Requirement analysis 评审并由独立 reviewer approved；批准前断言 design 节点不存在。
5. analysis 批准后断言需求设计节点首次出现。
6. 创建设计文档、API Contract、Data Contract，并分别评审和冻结。
7. 在需求设计中创建 Feature“支付接口支持 couponId”并绑定验收标准。
8. 提交 Requirement design 评审并 approved；批准前断言 split 节点不存在。
9. design 批准后断言任务拆分节点首次出现。
10. 创建任务“改造订单支付接口”，声明 Feature 覆盖、边界、影响范围、依赖和完成标准。
11. 提交唯一 Requirement split 评审并 approved；该 Revision 固化全部 TaskContract，不逐 Task 创建契约评审。
12. split 批准事务原子将 Task 释放到 ready；断言真实代码编写节点首次出现，Feature 不作为主节点。
13. Agent 领取 Task、获取 Context Package 并开始开发。
14. Agent 提交 ChangeSet 和 commit；断言响应无 reviewRound，工作池无 target=changeset 的 review 工作。
15. 提交 Task development 阶段评审；独立 reviewer 检出该 Revision 固化的 commit 并 approved，随后测试节点首次出现。
16. 测试 Agent 在同一测试节点创建多个 TestCase，并对当前 ChangeSet 提交 passed TestRun。
17. 提交 Task verification 阶段评审并 approved，随后验收节点首次出现。
18. 验收 Agent 重算完整 Completion Gate，提交 Task acceptance 阶段评审。
19. 独立 reviewer approved 后，验证批准事务已原子将 Task 和 Requirement 置为 done，无额外 complete task。

### 期望

- 所有关键步骤有 Timeline；
- 任务最终 done；
- 需求状态正确；
- 完整单 Task 画布恰好 6 个主节点、5 条 `workflow_next` 边；
- 每一步只有当前节点批准后才派生下一节点。

## 场景 2：测试失败后修复

### 步骤

1. 完成场景 1 到 Task development 当前批准、测试节点首次出现。
2. 创建测试用例。
3. 提交 failed TestRun，原因：payAmount 未抵扣。
4. 验证任务状态 test_failed。
5. 验证 Issue 自动生成。
6. 验证 acceptance 阶段不能通过完成门禁，Task 不进入 done。
7. 开发 Agent 获取 failed tests。
8. 提交第二个 ChangeSet。
9. 提交 passed TestRun。
10. 重新提交 development/verification 阶段并分别由独立 reviewer approved。
11. 提交 acceptance 阶段并由独立 reviewer approved，验证 Task 自动 done。

### 期望

- 失败时节点红色；
- Issue 有 reproduceCommand；
- 修复后任务变绿色；
- 时间线包含失败和修复过程。

## 场景 3：评审打回后修复

### 步骤

1. 提交 ChangeSet，并提交 Task development 阶段评审。
2. 评审 Agent 对该 Task development ReviewRound 提交 changes_requested。
3. 验证 Issue 自动生成。
4. 验证任务状态 review_failed。
5. 开发 Agent 提交新 ChangeSet。
6. 重新提交 Task development 阶段，并由独立 reviewer 检出新 ChangeSet commit 后 approved。
7. 测试通过并完成 verification 当前批准。
8. acceptance 当前批准时验证 Task 自动 done。

### 期望

- development 评审必须绑定 Task 阶段 Revision，且 snapshot 固化当前 ChangeSet id/commit；
- 不创建独立 ChangeSet ReviewRound 或双重代码审核；
- 打回原因可查看；
- 任务完成前必须关闭高优先级 Issue。

## 场景 4：版本冲突

### 步骤

1. Agent A 获取 task v1。
2. Agent B 获取 task v1。
3. Agent A 更新任务，版本变 v2。
4. Agent B 用 v1 更新任务。

### 期望

- Agent B 收到 VERSION_CONFLICT；
- 数据未被覆盖。

## 场景 5：上下文过期

### 步骤

1. Agent 领取任务并获取 ContextSnapshot。
2. 管理员修改并重新冻结 Contract。
3. Agent 使用旧 contextSnapshotId 提交 ChangeSet。

### 期望

- 返回 CONTEXT_SNAPSHOT_STALE，或 ChangeSet 标记 stale；
- 任务或 Issue 显示需重新确认。

## 场景 6：影响范围冲突

### 步骤

1. 创建任务 A，影响 `api:POST:/pay`。
2. 创建任务 B，影响 `api:POST:/pay`。
3. 两个任务均进入 active 状态。

### 期望

- 系统检测冲突；
- 生成 Issue 或 warning；
- 画布显示橙色/红色冲突边。

## 场景 7：幂等创建

### 步骤

1. 使用 Idempotency-Key `abc` 创建需求。
2. 网络超时模拟。
3. 使用相同 key 重试。

### 期望

- 返回同一需求；
- 不重复创建；
- Timeline 不重复产生关键业务事件。

## 场景 8：多 Agent 并发领取与租约回收

### 步骤

1. 创建 ready 任务。
2. Agent A 和 Agent B 同时对同一任务调用 claim。
3. 验证先到者领取成功，后到者收到 409 TASK_ALREADY_CLAIMED。
4. Agent A 停止发送 heartbeat。
5. 等待租约到期。
6. 验证系统产生 task.lease_expired 事件，任务状态回到 ready。
7. Agent B 再次 claim。

### 期望

- 同一任务同一时刻只有一个有效租约；
- 后到者收到 TASK_ALREADY_CLAIMED，数据不被覆盖；
- 租约到期后任务自动回 ready，Timeline 有 task.lease_expired；
- B 重新 claim 成功并生成新 lease 和新 ContextSnapshot。

## 场景 9：人类多人实时协作

### 目标

验证两个人类用户通过浏览器在同一画布上的实时协作能力（在线列表、软锁、文档更新、位置同步）。

### 步骤

1. 用户 A 和用户 B 分别在两个浏览器会话中登录并打开同一需求画布。
2. 验证 A 和 B 在在线用户列表中互相可见。
3. A 打开并开始编辑某设计文档。
4. 验证 B 端对应节点显示软锁头像/名称徽标（如"A 正在编辑"）。
5. A 保存文档。
6. 验证 B 收到文档更新（节点内容/版本更新，软锁释放后徽标消失）。
7. A 在画布上拖拽某节点到新位置。
8. 验证 B 端在 2 秒内同步该节点位置。

### 期望

- 在线用户列表双端互见，并标注当前活动；
- 软锁不阻止编辑，但 B 端有清晰的"他人正在编辑"提示；
- 文档保存后另一端收到更新；
- 节点位置按 last-write-wins 同步，延迟不超过 2 秒；
- 浏览器端 SSE 订阅使用一次性短时 stream token，凭证不出现在 URL 中。
