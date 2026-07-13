# 示例端到端验收：优惠券支付

## 1. 准备

- 创建项目：订单系统 Agent 协作 Demo；
- 创建仓库：order-service；
- 创建彼此隔离的 analysis、design、split、development、test、acceptance 和 review Agent；
- 每个 Agent 只读取所领取工作项返回的上下文、Skill 与任务指令；
- 所有 Review Agent 先领取精确 ReviewRound，再提交结论。

## 2. 渐进流程

### 2.1 需求分析

需求分析 Agent 调用：

```text
create_requirement
submit_requirement_stage_review requirement=REQ-001 stage=analysis
```

独立评审 Agent 领取返回的 ReviewRound 并批准：

```text
claim_next_work workType=review targetId=REQ-001
submit_review reviewRoundId=... status=approved
```

断言：

- analysis 摘要为 `isCurrent=true/effectiveStatus=approved`；
- 批准前画布只有需求分析节点，批准后才首次出现需求设计节点；
- Feature、Task、测试和验收节点均未出现。

### 2.2 需求设计

需求设计 Agent 在 analysis 当前批准后领取 design 工作，创建并评审设计产物：

```text
create_design_doc
submit_design_for_review
submit_review reviewRoundId=... status=approved
freeze_design

create_contract type=api
create_contract type=data
submit_contract_for_review
submit_review reviewRoundId=... status=approved
freeze_contract

create_feature title=优惠券校验
create_feature title=优惠券抵扣
submit_requirement_stage_review requirement=REQ-001 stage=design
```

另一独立评审 Agent 批准 design ReviewRound 后断言：

- design Revision 固化 DesignDoc、活动 Contract Baseline 和两个 Feature；
- Feature 只显示在需求设计详情，不生成主画布节点；
- design 批准前没有任务拆分节点，批准后才首次出现任务拆分节点。

### 2.3 任务拆分

任务拆分 Agent 读取当前 design Revision 并创建两个真实开发 Task：

```text
create_task title=实现优惠券校验 featureIds=[优惠券校验]
create_task title=实现优惠券抵扣与核销 featureIds=[优惠券校验,优惠券抵扣]
submit_requirement_stage_review requirement=REQ-001 stage=split
submit_review reviewRoundId=... status=approved
```

独立评审 Agent 批准 split ReviewRound 后断言：

- split Revision 固化 TaskContract、Feature 覆盖、边界、影响范围、依赖、测试要求和验收标准；
- TaskContract 不单独开启 ReviewRound，split 批准事务原子将关联 Task 释放到 ready；
- split 批准前不出现 Task 代码编写节点，也不能领取 Task；
- split 批准后首次派生两个代码编写节点；
- 此时完整主流程只有 3 个规划节点和 2 个代码编写节点，测试与验收仍未派生。

### 2.4 逐 Task 代码编写

开发 Agent 对 TASK-001 调用：

```text
claim_task task=TASK-001
get_context_package task=TASK-001
start_task task=TASK-001
submit_changeset task=TASK-001 commit=abc123 snapshotId=...
submit_task_stage_review task=TASK-001 stage=development
submit_review reviewRoundId=<task-development-review-round> status=approved
```

另一独立评审 Agent 批准 development ReviewRound 后断言：

- development 摘要为当前有效批准；
- ChangeSet 提交响应不含 reviewRound，代码审核只发生在上述 Task development ReviewRound；
- TASK-001 的测试节点首次出现；
- TASK-002 未批准 development 时，其测试节点仍不出现；
- 每个 Task 分支独立推进，不能用一个 Task 的批准放行另一个 Task。

### 2.5 单一测试节点内执行多个用例

测试 Agent 领取 TASK-001 verification 工作，在同一测试节点内创建并执行多个用例：

```text
create_test_case task=TASK-001 title=有效优惠券抵扣
create_test_case task=TASK-001 title=过期优惠券拒绝
create_test_case task=TASK-001 title=重复使用拒绝
submit_test_run testCase=... changeset=... status=passed
submit_test_run testCase=... changeset=... status=passed
submit_test_run testCase=... changeset=... status=passed
submit_task_stage_review task=TASK-001 stage=verification
```

独立评审 Agent 批准 verification ReviewRound 后断言：

- 三个 TestCase 聚合在 TASK-001 的唯一测试节点内，不生成三个画布节点；
- verification 批准前没有 TASK-001 验收节点，批准后才首次派生该节点；
- TestRun 失败会生成 Issue，并使原测试节点可整改，不创建失败或返工节点。

### 2.6 逐 Task 验收并原子完成

验收 Agent 领取 TASK-001 acceptance 工作，核对当前 ChangeSet、Git、Task development 当前批准、required tests、CI、
Context Snapshot、依赖、Contract Baseline、Issue 和冲突后调用：

```text
submit_task_stage_review task=TASK-001 stage=acceptance
```

独立评审 Agent 领取并批准 acceptance ReviewRound：

```text
submit_review reviewRoundId=... status=approved
```

断言：

- 服务端在批准事务内重算 Completion Gate 并将 TASK-001 置为 `done`；
- 不需要再调用 `complete_task`；
- TASK-002 仍按自己的代码编写、测试和验收链独立推进；
- 两个 Task 都因当前有效 acceptance 批准而完成后，Requirement 才变为 `done`；
- N=2 的完整画布严格为 `3 + 3N = 9` 个主节点、`2 + 3N = 8` 条主流程边。

## 3. 打回验证

任一阶段的独立评审 Agent 提交：

```text
submit_review reviewRoundId=... status=changes_requested comments=...
```

必须断言：

- 原节点显示审核不通过，并在原 scope/stage 创建 Issue；
- 不创建“打回”“返工”或重复阶段节点；
- 后续首次派生节点仍不可见；已经合法派生的历史下游节点保留，但叠加 blocked/stale；
- 原执行占用结束后可由新的合格 Agent 领取同一节点，修订事实并提交新的不可变 Revision；
- 新 ReviewRound 由另一独立 reviewer 批准后，原节点恢复审核通过并继续流程。
