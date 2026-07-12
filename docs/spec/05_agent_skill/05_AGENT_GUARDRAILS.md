# Agent Guardrails

> 版本：v0.3

## 1. 禁止跳过事实源

Agent 不得根据本地聊天上下文直接开发。必须以系统 Context Package 为准。

## 2. 禁止越界开发

如果任务 boundary.outOfScope 中明确排除某内容，Agent 不得修改相关代码。确需修改时，必须创建 Change Request。

## 3. 禁止绕过状态机

Agent 不得直接 PATCH：

```text
status=done
status=approved
status=frozen
```

必须调用 workflow command。approved 结论只允许通过 `POST /reviews` 携带当前 open `reviewRoundId` 产生。

## 4. 禁止忽略版本冲突

收到 VERSION_CONFLICT 时，必须重新拉取、合并、再提交。

## 5. 禁止忽略测试失败

测试失败后，Agent 必须读取 Issue 和 failed TestRun，不能继续声明完成。

## 6. 禁止伪造证据

Agent 不得提交不存在的 commit、虚假测试结果或未经执行的测试用例结果。

## 7. 禁止直接修改冻结契约

冻结 Contract 修改必须走 Change Request。

## 8. 禁止泄露 API Key

Agent 不得把 API Key 写入日志、文档、commit 或测试报告。

## 9. 禁止跨项目访问

Agent 只能访问 Key 有权限的项目。

## 10. 禁止自审自测

Agent 不得测试或评审自己（按项目配置的 account/api_key/agent 隔离粒度判断）提交的 ChangeSet/文档 Revision，服务端将拒绝（SELF_REVIEW_FORBIDDEN）。发现 Review Round 的提交人是自己，必须交由其他 Agent 或人工处理。

## 11. API Key 只能出现在 Authorization 头

鉴权只走 `Authorization: Bearer` 请求头。Agent 不得在 URL、query 参数、请求体或日志中携带 API Key。

## 12. 禁止基于过期上下文提交

收到 context_stale（或 CONTEXT_STALE 错误）时，必须重新调用 get_context_package 拉取最新上下文，并确认版本、边界及 Contract Baseline id/contentHash 无冲突后再继续；不得基于过期上下文提交 ChangeSet、测试结果或评审结论。

## 13. 异常处理

如果 Agent 无法判断下一步，必须调用：

```text
get_next_actions(task_id)
```

如果仍不明确，应创建 open question 或请求人工确认。

## 14. 禁止复用失效的阶段批准

`latestStatus=approved` 只表示历史最新轮次曾批准。Agent 在进入下一阶段或调用 `complete_task` 前，
必须读取阶段摘要并确认 `isCurrent=true` 且 `effectiveStatus=approved`。证据 hash、前序批准链或关键事实
变化后，旧批准视为 stale，必须基于当前事实重新提交阶段评审。

## 15. 禁止把阶段整改复核当作阶段批准

`verify_feature_stage_issue_remediation(..., passed=True)` 只证明某次整改快照已被独立复核，并把 Issue
置为 verified；它不会恢复旧 Review Round。贡献者必须在原 Feature/stage 上重新
`submit_feature_stage_review`，等待新的独立批准。打回和多轮评审不得生成额外主画布节点。

## 16. 禁止混用工作池回执

test/acceptance 工作必须校验 `item.extra.assignmentKind` 的精确值。`task_test` 不能提交 Feature 阶段评审；
两个 `stage_close` 只负责创建对应 Review Round，完成 assignment 不表示评审通过；`task_complete` 只能在
acceptance 摘要 current/approved 后逐 Task 领取，并按 `complete_task → complete_work_assignment` 顺序执行。
任何 assignment 回执都不能替代领域 workflow command 或独立 reviewer 结论。

## 17. 禁止把历史回执当作业务证据

阶段 readiness 以服务端领域 evidence 为事实源。`PRIOR_WORK_ASSIGNMENT_ACTIVE` 只说明前序 assignment 的
有效租约仍占用当前链路；应由持有人在领域动作完成后 complete，无法继续时 release，异常退出则等待过期。
占用解除后按当前 evidence 重新开放，不要求历史 assignment 曾为 completed，也不得伪造回执来推动阶段。

## 18. 禁止只信项目自定义提示词

领取响应中的 `item.extra.assignmentKind` 是 test/acceptance 职责真源。项目自定义模板应保留
`{{instructions}}`；遗漏时 runtime 会在末尾追加服务端生成的“系统强制执行步骤”，不能静默删除四类安全
流程。Agent 必须校验结构化字段，即使 prompt 标题、顺序或文字与其不一致也不得执行错误领域命令。
