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
5. 等待确认或评审
```

每个功能点必须有明确边界。

### 2.3 设计阶段

```text
1. get_requirement_context
2. 读取仓库 code map
3. 编写设计文档
4. 创建 API/Data/Page/Job Contract
5. submit_design_for_review
6. approve 后 freeze contract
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
1. 读取 frozen contracts
2. create_task
3. 声明 impact areas
4. 声明 dependencies（POST /tasks/{id}/dependencies）
5. submit_task_for_review
6. approve 后进入 ready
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
7. 按打回感知协议轮询 get_next_actions（初始 30 秒，指数退避至 5 分钟上限）
```

开发 Agent 必须遵守：

- 不超边界；
- 不基于过期上下文；
- 不直接完成任务。

### 2.6 测试阶段

```text
1. get_context_package
2. 拉取被测代码：
   - 从 context package 的 repositories[].gitUrl 克隆或更新仓库
   - git fetch origin <changeset.branch>
   - git checkout <changeset.commits[].sha>（检出 ChangeSet 指定的 commit）
3. create_test_case
4. 执行测试
5. submit_test_run
6. 失败时填写 reproduce_command 和 logs，可用 submit_test_evidence 附加证据
7. 验证修复时调用 verify_issue(issue_id, passed, note)
```

测试 Agent 不得凭 diff_summary 臆测结果，必须基于检出的实际代码编写并执行测试。

### 2.7 评审阶段

```text
1. 获取目标对象和版本
2. 评审 ChangeSet 时同样拉取代码：repositories[].gitUrl + changeset.branch + commits[].sha
   执行 git fetch + checkout 指定 commit 后再阅读代码
3. 检查内容
4. submit_review
5. 通过或打回
```

approve 环节说明：

- `submit_requirement_for_review` / `submit_design_for_review` / `submit_task_for_review` 只是让对象进入评审状态；
- approve 是独立动作，由评审人（人类或被授权的评审 Agent）调用对应端点：
  `POST /requirements/{id}/approve`、`POST /design-docs/{id}/approve`、`POST /tasks/{id}/approve`；
- 不得 approve 自己提交的对象，服务端将返回 SELF_REVIEW_FORBIDDEN。

### 2.8 失败处理阶段

实现问题的标准修复序列（状态机 v0.2：test_failed/review_failed → in_progress，租约保留）：

```text
1. 通过轮询 get_next_actions 收到 test_failed / review_failed
2. 租约仍有效，无需重新 claim；任务状态回到 in_progress
3. get_issue / get_open_issues 读取关联 Issue 和评审意见
4. 判断原因类型：实现 / 设计 / 需求 / 环境
5. 实现问题：修复代码 → submit_changeset（旧 ChangeSet 自动 superseded）
6. resolve_issue(issue_id, resolution) 说明修复方式
7. 等待测试/评审 Agent 重测重审
8. 测试 Agent 调用 verify_issue(issue_id, passed, note)；
   passed=false 时服务端把 Issue 置回 open，回到第 3 步
9. 全部 Issue 验证通过、mustPassChecks 满足后调用 complete_task
```

任务被打回但判定为设计/需求问题时的分支：

```text
1. create_change_request（说明打回根因指向设计或需求缺陷，affected_targets 指向相关文档）
2. 协调 Agent 调用 analyze_change_request 分析影响范围
3. accept_change_request 或 reject_change_request
4. accept 后相关文档进入 change_pending，走 implement → close 完成文档修订
5. 修订后的文档重新评审（submit_*_for_review → approve）
6. 任务基于新上下文（重新 get_context_package）继续修复
```

其他状态提示（状态机 v0.2）：

- blocked / context_stale 解除后任务恢复 previous_status；
- done 的任务可通过 reopen_task 重开（done → ready），需重新 claim。

## 3. next-actions 协议

Agent 在不确定下一步时，必须调用：

```text
get_next_actions()   # GET /agent/tasks/next-actions
```

不得自行跳过流程。

## 4. 完成协议

任务完成必须由服务端判断。Agent 只能调用：

```text
complete_task(task_id)
```

如果失败，Agent 根据返回 missing conditions 处理。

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
