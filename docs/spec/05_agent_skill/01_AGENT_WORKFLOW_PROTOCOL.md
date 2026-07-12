# Agent 工作流程协议

> 版本：v0.3

## 1. 协作协议目标

确保不同 Agent 在同一事实源下工作，并且每一步都有系统记录。

## 2. 阶段协议

### 2.1 新需求阶段

Agent 收到用户需求时：

```text
1. 澄清需求
2. 整理需求文档
3. 提取验收标准
4. 用户确认
5. create_requirement
6. submit_requirement_for_review 或标记 ready_for_design
```

输出要求：

- Markdown；
- structured_json；
- 验收标准；
- 范围；
- 非目标。

### 2.2 功能点拆分阶段

```text
1. get_requirement
2. 分析功能点
3. create_feature
4. 功能点绑定验收标准
5. submit_feature_stage_review(feature_id, "feature")，固化功能点与已批准需求事实
6. 独立评审人 get_feature_stage_review_context(reviewRoundId) 后 submit_review
7. 仅当摘要 isCurrent=true 且 effectiveStatus=approved 时进入设计
```

每个功能点必须有明确边界。

### 2.3 设计阶段

```text
1. get_feature_stage_gate(feature_id, "design")，确认功能点阶段批准仍有效
2. get_requirement_context
3. 读取仓库 code map
4. 编写设计文档并创建 API/Data/Page/Job Contract
5. DesignDoc submit_design_for_review → 独立 submit_review → freeze_design
6. 每个 Contract 独立 submit-review → submit_review(reviewRoundId) → freeze_contract
7. DesignDoc 和全部 Contract 均完成自身评审并冻结后，submit_feature_stage_review(feature_id, "design")
8. 独立评审人读取 Feature 阶段上下文并 submit_review
9. 仅当 design 摘要 isCurrent=true 且 effectiveStatus=approved 时进入开发工作
```

设计必须说明：

- 接口；
- 表结构；
- 页面；
- 定时任务；
- 异常；
- 权限；
- 兼容性；
- 风险。

### 2.4 任务拆分阶段

```text
1. 确认 Feature design 阶段批准 current；历史 latestStatus=approved 不足以放行
2. 读取 frozen contracts 的 active Baseline id/contentHash
3. create_task，contractLinks 只传 contractBaselineId
4. 声明 impact areas
5. 声明 dependencies（POST /tasks/{id}/dependencies）
6. 先读取 review Gate，再 submit_task_for_review
7. 独立评审人用返回的 reviewRoundId 调用 submit_review(approved)，任务进入 ready
```

任务必须有：

- goal；
- boundary；
- impactAreas；
- completionCriteria；
- test requirements。

### 2.5 开发阶段

```text
1. list_claimable_tasks
2. claim_task(task_id, lease_minutes=120)
3. get_context_package
4. start_task（claimed → in_progress）
5. 本地开发（长任务每 30 分钟 heartbeat_lease，见 §8 租约管理协议）
6. submit_changeset
7. 等待当前 ChangeSet 的可信 Git Verification 与独立代码评审批准
8. Feature 下全部开发工作项事实齐备后，由阶段收口执行者 submit_feature_stage_review(feature_id, "development")
9. 独立评审人读取阶段上下文并批准；批准 current 后才能创建 TestRun
```

开发 Agent 必须遵守：

- 不超边界；
- 不基于过期上下文；
- 不直接完成任务。

### 2.6 测试阶段

```text
1. get_work_queue(project_id, work_types=["test"], readiness=["ready"])
2. 对 Feature 下每个 Task 的队列项逐一 claim_next_work(work_types=["test"], target_id=task_id)
3. require_work_assignment_kind(claim, "task_test")；不能只检查 workType=test
4. get_context_package
5. 拉取被测代码：
   - 从 context package 的 repositories[].gitUrl 克隆或更新仓库
   - git fetch origin <changeset.branch>
   - git checkout <changeset.commits[].sha>（检出 ChangeSet 指定的 commit）
6. required TestCase 为 0 时先 create_test_case；对当前 ChangeSet 执行并 submit_test_run
7. 失败时填写 reproduce_command/logs 并走 Issue 闭环；验证修复时调用
   verify_issue(issue_id, passed, [{"type": "test_run", "id": new_test_run_id}], note)
8. 当前 Task 全部 required 最新 TestRun 通过后 complete_work_assignment(task_test_assignment_id)
9. 所有 Task 测试领域证据满足，且已有 active task_test 占用均完成、释放或过期后，领取目标 Feature 的
   test 工作并 require verification_stage_close
10. submit_feature_stage_review(feature_id, "verification")，创建 Review Round 后立即 complete 收口 assignment
11. 独立 reviewer 领取 Review Round 并批准；摘要 current/approved 后才开放 acceptance
```

测试 Agent 不得凭 diff_summary 臆测结果，必须基于检出的实际代码编写并执行测试。

### 2.7 评审阶段

```text
1. 获取目标对象当前 open Review Round，确认 revisionId/revisionNumber；Feature 阶段调用
   get_feature_stage_review_context(reviewRoundId)，读取不可变 snapshot、hash 与 contributors
2. 评审 ChangeSet 时同样拉取代码：repositories[].gitUrl + changeset.branch + commits[].sha
   执行 git fetch + checkout 指定 commit 后再阅读代码
3. 检查内容
4. submit_review(reviewRoundId, status, comments)
5. 通过或打回
```

Review Round 说明：

- Requirement / Design / Contract / Task 的 `submit-review` 返回绑定当前不可变 Revision 的 open Review Round；ChangeSet 提交也返回自己的 Review Round；
- Feature 阶段 Review Round 绑定 `feature_stage_revision`；评审人不得用实时画布或变更后的事实替代该轮快照；
- 评审人只能通过 `POST /reviews` 携带 `reviewRoundId` 提交 commented / approved / changes_requested / rejected；
- commented 不关闭轮次，其余结论关闭轮次并由服务端推进对象状态；
- 不存在额外 direct approve 动作；不得评审自己提交的 Revision，服务端返回 SELF_REVIEW_FORBIDDEN。

### 2.8 失败处理阶段

实现问题的标准修复序列（状态机 v0.2：test_failed/review_failed → in_progress，租约保留）：

```text
1. 通过轮询 get_next_actions 收到 test_failed / review_failed
2. 租约仍有效，无需重新 claim；任务状态回到 in_progress
3. get_issue / get_open_issues 读取关联 Issue 和评审意见
4. 判断原因类型：实现 / 设计 / 需求 / 环境
5. 实现问题：修复代码 → submit_changeset（旧 ChangeSet 自动 superseded）
6. 等待新 ChangeSet 完成服务端 Git 验证，再调用
   resolve_issue(issue_id, resolution, fixed_changeset_id=new_changeset_id)
7. 等待测试/评审 Agent 重测重审
8. 独立测试 Agent 重新执行测试，调用
   verify_issue(issue_id, passed, [{"type": "test_run", "id": new_test_run_id}], note)；
   passed=false 时服务端把 Issue 置回 open，回到第 3 步
9. passed=true 进入 verified 后调用 close_issue(issue_id) 显式关闭
10. 全部 Issue 可信关闭、mustPassChecks 满足后调用 complete_task
```

`resolve_issue` 不接受只有文字说明的修复声明；必须提供 `fixed_changeset_id` 或至少一条
`evidence_refs`。`verify_issue` 不接受客户端自报布尔值作为证据，引用的 TestRun/CI/Runner
执行必须晚于当前 Resolution 且结论一致。high/critical Issue 还必须包含已验签 Runner 的执行证据。
`wont_fix` / `duplicate` / `invalid` 不属于复验结论，只能由有权限的人员调用
`close_issue(reason=..., note=...)` 作出带非空理由的风险接受。

任务被打回但判定为设计/需求问题时的分支：

```text
1. create_change_request（说明打回根因指向设计或需求缺陷，affected_targets 指向相关文档）
2. 协调 Agent 调用 analyze_change_request 分析影响范围
3. accept_change_request 或 reject_change_request
4. accept 后相关文档进入 change_pending，走 implement → close 完成文档修订
5. 修订生成新 Revision 后重新评审（submit_*_for_review → submit_review(reviewRoundId)）
6. 任务基于新上下文（重新 get_context_package）继续修复
```

Feature 阶段评审打回时不创建新阶段或新画布节点，闭环固定为：

```text
1. get_feature_stage_review_summary，确认 changes_requested/rejected 和关联 Issue
2. 贡献者修复原阶段事实
3. remediate_feature_stage_issue(feature_id, stage, issue_id, note)，服务端固化整改证据 hash
4. 另一隔离主体 verify_feature_stage_issue_remediation(..., remediation_id, passed, note)
5. passed=false 回到第 2 步；passed=true 只令 Issue verified
6. 原贡献者重新 submit_feature_stage_review(feature_id, stage)，创建新 Review Round
7. 独立评审人重新读取 stage context 并评审；旧 approved/旧快照永不复活
```

其他状态提示（状态机 v0.2）：

- blocked / context_stale 解除后任务恢复 previous_status；
- done 的任务可通过 reopen_task 重开（done → ready），需重新 claim。

## 3. next-actions 协议

Agent 在不确定下一步时，必须调用：

```text
get_next_actions(task_id)   # GET /agent/tasks/{taskId}/next-actions
```

不得自行跳过流程。

## 4. 完成协议

任务业务状态必须由服务端判断。领取 `task_complete` 后，Agent 只能通过以下领域命令推进：

```text
complete_task(task_id)
```

如果失败，Agent 根据返回 missing conditions 处理。

最终完成固定使用四类 assignment，不能合并：

```text
1. 所有 Task 测试领域证据满足，且没有 active task_test 占用
2. 领取 Feature verification_stage_close → 提交 verification Review Round → complete 收口回执
3. 独立 reviewer 使用摘要 `latestReviewRoundId` 恢复轮次并批准 verification，且摘要 current/approved
4. 领取 Feature acceptance_stage_close → 执行完整验收 → 提交 acceptance Review Round → complete 收口回执
5. 独立 reviewer 批准 acceptance，且摘要 isCurrent=true/effectiveStatus=approved
6. 对每个 Task 分别领取 task_complete → complete_task(task_id) → complete_work_assignment(assignment_id)
```

阶段收口的 assignment 回执只验证同一持有人在领取后提交了对应 Review Round，不等待也不替代独立批准。
`task_complete` 在 acceptance 真正批准前不会出现；不得先领取 Task acceptance 工作再提交 Feature 阶段评审。
队列用 `PRIOR_WORK_ASSIGNMENT_ACTIVE` 阻止同一链路的前序 active 占用与后续工作并行；完成、释放或过期
后按当前领域 evidence 重新派生下一工作。历史 completed 回执不是业务门禁，也不得被 Agent 当作阶段证据。

执行 `submit_task_for_review`、`claim_task` 或 `complete_task` 前可调用 `GET /tasks/{id}/gates` 查看 review/claim/completion 的逐项裁决；命令仍会重新计算，不能把查询结果当成放行凭证。

## 5. 变更协议

冻结对象变更必须走：

```text
create_change_request
analyze_change_request
accept/reject
implement
close
```

## 6. 版本协议

Agent 修改文档必须带 version。出现版本冲突时：

1. 重新拉取；
2. 合并变更；
3. 再提交；
4. 不允许覆盖。

## 7. 幂等协议

所有创建和提交动作必须带 Idempotency-Key。

## 8. 租约管理协议

1. `claim_task(task_id, lease_minutes=120)` 领取任务并获得租约；
2. 长任务必须每 30 分钟调用 `heartbeat_lease(task_id)`（`POST /tasks/{id}/lease/heartbeat`）续期；
3. 收到 `TASK_ALREADY_CLAIMED` 的标准应对：任务已被其他 Agent 持有，调用 `get_next_actions` 换一个任务，不得强抢、不得对同一任务反复重试 claim；
4. 收到 `LEASE_EXPIRED`：租约已过期，必须重新 claim 成功后才能继续提交；
5. Agent 异常退出后无需人工干预：租约到期自动释放，任务回 ready，可被其他 Agent 领取；
6. 主动放弃任务时调用 `release_task(task_id)`，不要静默弃置让租约干等过期。

非开发 Work Assignment 遵循同一租约纪律，但使用独立命令：

1. 领取响应 `claim.kind=assignment` 时保存 `assignmentId` 与 `expiresAt`；
2. 预计工作会超过剩余 TTL 时调用 `heartbeat_work_assignment(assignment_id, lease_minutes=60)`；
3. 只有领取时的精确 Principal 且仍具备对应工种能力可以续期；每次逻辑心跳使用新的幂等键，网络重试复用原键；
4. 收到 `WORK_ASSIGNMENT_LEASE_EXPIRED` 后必须重新 `claim_next_work`，旧 assignment 不得复活；
5. 完成领域动作后调用 `complete_work_assignment`，主动放弃时调用 `release_work_assignment`。heartbeat 不代表领域动作完成。
