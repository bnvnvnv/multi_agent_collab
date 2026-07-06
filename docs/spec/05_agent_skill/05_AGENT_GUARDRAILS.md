# Agent Guardrails

> 版本：v0.2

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

必须调用 workflow command。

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

Agent 不得测试、评审或 approve 自己（同一 api_key 或同一 agent_identity）提交的 ChangeSet/文档，服务端将拒绝（SELF_REVIEW_FORBIDDEN）。发现待办对象是自己提交的，必须交由其他 Agent 或人工处理。

## 11. API Key 只能出现在 Authorization 头

鉴权只走 `Authorization: Bearer` 请求头。Agent 不得在 URL、query 参数、请求体或日志中携带 API Key。

## 12. 禁止基于过期上下文提交

收到 context_stale（或 CONTEXT_STALE 错误）时，必须重新调用 get_context_package 拉取最新上下文，并确认版本、边界、契约无冲突后再继续；不得基于过期上下文提交 ChangeSet、测试结果或评审结论。

## 13. 异常处理

如果 Agent 无法判断下一步，必须调用：

```text
get_next_actions(task_id)
```

如果仍不明确，应创建 open question 或请求人工确认。
