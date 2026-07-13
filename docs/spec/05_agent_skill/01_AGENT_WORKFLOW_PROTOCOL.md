# Agent 工作流程协议

> 版本：v0.4

## 1. 协作协议目标

确保不同 Agent 在同一事实源下工作，并且每一步都有系统记录。

## 2. 阶段协议

### 2.1 需求分析阶段

```text
1. 澄清需求并获得用户确认
2. create_requirement，保存 Markdown + structured_json
3. 精确领取 workType=analysis、assignmentKind=requirement_analysis 的该 Requirement 执行工作
4. 分析补充材料必须先 update_requirement，写入 Markdown/structured_json 并生成新 Requirement Revision
5. submit_requirement_stage_review(requirement_id, "analysis")，禁止附加节点完成证据 body
6. 独立 reviewer 对绑定的 Requirement Revision 调用 submit_review
7. 仅当 summary.isCurrent=true 且 effectiveStatus=approved 时开放需求设计
```

输出必须包含目标、范围、非目标、约束、用户故事、验收标准、风险和未决问题。需求分析未通过前，系统
不得派生需求设计节点，也不得创建 Feature 或 Task。

### 2.2 需求设计阶段

```text
1. get_requirement_stage_gate(requirement_id, "design")
2. 精确领取 workType=design、assignmentKind=requirement_design 的该 Requirement 执行工作
3. get_requirement_context 并读取仓库 code map
4. 编写 DesignDoc，创建 API/Data/Page/Job Contract
5. DesignDoc 独立评审通过后 freeze_design
6. 每个 Contract 独立评审通过后 freeze_contract，取得 active Baseline
7. create_feature，固化版本化功能点、边界和验收标准映射
8. submit_requirement_stage_review(requirement_id, "design", completion_summary=..., checklist=...,
   evidence_refs=..., structured_evidence=...)
9. 独立 reviewer 批准且摘要仍 current 后开放任务拆分
```

Feature 是本阶段的结构化产物，不是主画布节点。DesignDoc/Contract 自身批准不能替代 Requirement design
阶段批准；阶段 Revision 必须固化全部设计事实和贡献者。

### 2.3 任务拆分阶段

```text
1. get_requirement_stage_gate(requirement_id, "split")，确认前序 design 当前批准
2. 精确领取 workType=split、assignmentKind=requirement_split、目标为该 Requirement 的执行工作
3. 读取当前 design snapshot、Feature 清单、冻结 Contract Baseline 和仓库 code map
4. 可调用 get_split_suggestions；若缺少结构化 impact/有效 Contract 而返回 409，回原 design 节点补证据
5. create_task，以 featureIds 声明一个或多个 Feature 覆盖，并补齐 goal、boundary、impactAreas、
   completionCriteria、testRequirements、可写 path 和 Contract Baseline
6. 声明 dependencies；每个 TaskContract Revision 由本次 split Revision 统一固化
7. 校验 Feature 覆盖、依赖和验收标准无遗漏
8. submit_requirement_stage_review(requirement_id, "split")
9. 独立 reviewer 批准且摘要仍 current 后，首次派生 N 个真实 Task 代码编写分支
```

拆分阶段仍只有一个 Requirement 节点；Feature 不生成节点。只有 split 批准后，Task 才进入主画布和可领取
队列；每个 Task 的 `testRequirements` 在后续唯一测试节点内展开为多个用例，不另建测试 Task。

### 2.4 代码编写阶段

```text
1. 确认所属 Requirement split 当前批准，list_claimable_tasks
2. claim_task -> get_context_package -> start_task
3. 本地开发，长任务按租约心跳
4. submit_changeset
5. 等待可信 Git Verification 与 CI（如要求）满足 development Evidence Gate
6. submit_task_stage_review(task_id, "development")，这是唯一代码审核 ReviewRound
7. 独立 reviewer 检出该 Revision 固化的 ChangeSet commit 对抗审核；打回时 Issue 留在原开发节点
8. approved 且摘要仍 current 后，首次派生该 Task 的测试节点
```

开发 Agent 不得超边界、基于过期 Context Package 提交或直接完成 Task。

### 2.5 测试阶段

```text
1. get_task_stage_gate(task_id, "verification") 并领取该 Task 的 verification 工作项
2. get_context_package，检出当前 ChangeSet 的真实 commit
3. 在同一测试节点内创建多个 TestCase；零 required 用例时先补齐
4. 对当前 ChangeSet 执行全部 required 用例并 submit_test_run
5. 失败时记录 reproduce_command/logs 并进入 Issue 修复/复验闭环
6. 全部 required 最新结果满足门禁后 submit_task_stage_review(task_id, "verification")
7. 独立 reviewer 批准且摘要仍 current 后，首次派生同一 Task 的验收节点
```

一个 TestCase 不能生成一个主画布节点。测试 Agent 不得凭 diff_summary 臆测结果，必须基于检出的实际代码
执行测试。

### 2.6 验收阶段

```text
1. get_task_stage_gate(task_id, "acceptance") 并领取该 Task 的 acceptance 工作项
2. 重算当前 ChangeSet、Task development 当前批准、required 测试、CI、Context、依赖、Contract、Issue 和冲突
3. submit_task_stage_review(task_id, "acceptance", completion_summary=..., checklist=...,
   evidence_refs=..., structured_evidence=...)
4. ReviewRound 创建成功时服务端原子完成本次 acceptance execution assignment
5. 独立 reviewer 批准时，服务端原子重算门禁并将 Task 置为 done
6. 摘要 isCurrent=true/effectiveStatus=approved，且同一 Requirement 全部 Task done 后，服务端汇总 Requirement 完成
```

若 acceptance 被 `changes_requested/rejected`，仍停留在同一 Task 验收节点。重新领取该节点后，读取负面
Review/Issue，更换 `completionSummary` 并补充 `checklist/evidenceRefs/structuredEvidence` 后重提。只要
verification 仍 current/approved 且底层测试事实未变化，就不创建新测试节点，也不重复执行无关测试。

### 2.7 对抗评审阶段

```text
1. 获取 open ReviewRound，核对真实 targetType/targetId/targetStage/revisionId/revisionNumber
2. 读取其绑定的不可变 Revision、snapshot、hash、basis approvals 和 contributors
3. 评审 Task development 时检出 Revision snapshot 指定的 ChangeSet commit 后检查代码；不得寻找或创建
   target=changeset 的独立 ReviewRound
4. submit_review(reviewRoundId, commented|approved|changes_requested|rejected, comments)
5. 打回时 Issue 留在原 scope/stage；修改领域事实或非 analysis 节点完成证据后创建新 Revision 和新 ReviewRound
```

`commented` 不关闭轮次，其余结论关闭轮次。产品层把 rejected 与 changes_requested 都展示为“审核不通过”。
评审人不得使用实时画布替代绑定快照，不得评审自己贡献的 Revision，也不得通过额外 direct approve 命令。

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
10. 全部 Issue 可信关闭、mustPassChecks 满足后重新提交当前阶段；Task 只在 acceptance 独立批准时完成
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

任一主流程阶段评审打回时不创建新阶段或新画布节点，闭环固定为：

```text
1. 读取 Requirement/Task 对应 stage review-summary、负面 Review 和关联 Issue
2. 释放或完成旧 assignment；服务端让原节点重新进入可领取状态
3. 新执行 Agent 领取同一 scope/stage，在原事实对象上完成整改；非 analysis 可更换节点完成证据，
   analysis 必须先更新 Requirement 原生版本
4. 调用对应 requirement/task stage submit-review，创建新 ReviewRound
5. 独立 reviewer 读取新 Revision 并重新评审
6. 未通过则回到第 2 步；通过后才允许派生下一阶段
```

旧 approved、旧快照和历史 completed receipt 永不复活。Issue 的可信 resolve/verify/close 仍按其来源和严重级
执行，但这些动作不能替代新一轮阶段批准。

其他状态提示（状态机 v0.2）：

- blocked / context_stale 解除后任务恢复 previous_status；
- done 的任务可通过 reopen_task 重开（done → ready），需重新 claim。

## 3. next-actions 协议

Agent 在不确定下一步时，必须调用：

```text
get_next_actions(task_id)   # GET /agent/tasks/{taskId}/next-actions
```

不得自行跳过流程。

## 4. 自动完成协议

Task 业务状态必须由服务端判断。`submit_task_stage_review(task_id, "acceptance")` 只创建不可变
Revision 和 ReviewRound，不完成 Task；另一独立 reviewer 的 `submit_review(..., "approved")` 是唯一主流程
完成命令。服务端必须在该批准事务内重算 Completion Gate，失败则拒绝批准并返回 missing conditions，成功
才把 Task 置为 `done` 并汇总 Feature/Requirement。

最终完成顺序固定如下：

```text
1. Task development 当前批准后，执行并提交 verification
2. 独立 reviewer 批准 verification，且摘要 current/approved
3. 同一 Task 执行并提交 acceptance
4. acceptance ReviewRound 创建成功时，服务端原子完成本次 execution assignment
5. 独立 reviewer 批准 acceptance；批准事务原子完成 Task，摘要必须 current/approved
6. Requirement 全部 Task 满足上述条件后由服务端汇总完成
```

阶段 execution assignment 在对应 submit-review 成功时由服务端原子关闭，不等待也不替代独立批准。
队列用 `PRIOR_WORK_ASSIGNMENT_ACTIVE` 阻止同一 scope/stage 重复占用；提交、释放或过期后按当前领域
evidence 重新开放。历史 completed 回执不是业务门禁，也不得被 Agent 当作阶段证据。

执行 `claim_task` 或提交 acceptance 评审前可调用 `GET /tasks/{id}/gates` 查看 claim/completion 的逐项
裁决；提交和批准命令仍会重新计算，不能把查询结果当成放行凭证。TaskContract 不再逐个提交评审，
唯一 Requirement split 评审批准后服务端原子将关联 Task 释放到 `ready`。
`POST /tasks/{id}/complete` 仅为旧客户端兼容接口，不属于六阶段主流程，也不得作为 acceptance 批准后的
必需步骤。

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
5. 阶段 execution 在 submit-review 成功时自动完成；Review/Triage 等工作完成后调用
   `complete_work_assignment`，主动放弃时调用 `release_work_assignment`。heartbeat 不代表领域动作完成。
