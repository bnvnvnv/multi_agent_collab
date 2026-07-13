# Agent Guardrails

> 版本：v0.4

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

Agent 不得测试自己提交的 ChangeSet，也不得评审包含自己贡献的 Task development 或文档 Revision（按项目
配置的 account/api_key/agent 隔离粒度判断），服务端将拒绝（SELF_REVIEW_FORBIDDEN）。ChangeSet 不单独创建
ReviewRound；发现 Task development ReviewRound 的 contributors 包含自己时，必须交由其他 Agent 或人工处理。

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

`latestStatus=approved` 只表示历史最新轮次曾批准。Agent 在进入下一阶段或确认 Task 完成前，
必须读取阶段摘要并确认 `isCurrent=true` 且 `effectiveStatus=approved`。证据 hash、前序批准链或关键事实
变化后，旧批准视为 stale，必须基于当前事实重新提交阶段评审。

## 15. 禁止用整改或回执恢复旧批准

Issue 的 resolve/verify/close 和 assignment complete 都不能恢复旧 ReviewRound。打回后必须在原
Requirement/Task + stage 上修复事实，生成新 Revision 并重新提交阶段评审，等待新的独立批准。打回和
多轮评审不得生成额外主画布节点。

非 analysis 阶段允许用变化后的 `completionSummary/checklist/evidenceRefs/structuredEvidence` 补充本节点
完成材料，但它们不能伪造或替代 ChangeSet、TestRun、Contract、Completion Gate 等服务端事实。
Requirement analysis 不接受临时节点完成证据；必须先更新 Requirement Markdown/structuredJson 并生成新版本。

## 16. 禁止混用工作池目标和回执

领取后必须核对结构化 `scopeType + scopeId + stage`：Requirement 只允许 analysis/design/split，Task 只允许
development/verification/acceptance。执行 assignment 与 review assignment 不能互换；execution assignment
在阶段提交成功时自动完成，但不表示评审通过。Task acceptance 执行者只负责提交 Revision；独立 reviewer 批准时由服务端
原子完成 Task，不得再要求 `complete_task`。
任何 assignment 回执都不能替代领域 workflow command 或独立 reviewer 结论。

## 17. 禁止把历史回执当作业务证据

阶段 readiness 以服务端领域 evidence 为事实源。`PRIOR_WORK_ASSIGNMENT_ACTIVE` 只说明前序 assignment 的
有效租约仍占用当前链路；阶段 execution 在对应 submit-review 成功时原子完成，Review/Triage 在领域动作后
显式 complete，无法继续时 release，异常退出则等待过期。
占用解除后按当前 evidence 重新开放，不要求历史 assignment 曾为 completed，也不得伪造回执来推动阶段。

## 18. 禁止只信项目自定义提示词

领取响应中的真实 scope/stage/target 是职责真源。项目自定义模板应保留 `{{instructions}}`；遗漏时 runtime
会在末尾追加服务端生成的“系统强制执行步骤”，不能静默删除阶段安全流程。Agent 必须校验结构化字段，
即使 prompt 标题、顺序或文字与其不一致也不得执行错误领域命令。
