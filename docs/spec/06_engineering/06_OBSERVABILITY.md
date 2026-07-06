# 可观测性设计

## 1. 日志

所有请求日志包含：

- requestId；
- method；
- path；
- statusCode；
- latency；
- accountId；
- apiKeyId；
- agentName；
- errorCode。

禁止输出：

- API Key 原文；
- 密码；
- 敏感业务数据。

## 2. 指标

建议指标：

```text
api_request_total
api_request_duration_ms
workflow_transition_total
timeline_event_total
task_claim_total
task_complete_total
test_failed_total
review_failed_total
issue_open_total
context_snapshot_stale_total
conflict_detected_total
```

## 3. 链路追踪

每次请求使用 `X-Request-Id`。如果调用链较复杂，内部服务也传递 requestId。

## 4. Timeline 和 Audit

Timeline 面向用户和 Agent，Audit 面向安全和排错。

## 5. 告警

核心告警项：

- API 5xx 过多；
- 数据库连接失败；
- 事件 outbox 堆积；
- 测试失败数量异常；
- 任务长期 claimed 无心跳；
- API Key 认证失败过多。

## 6. 运维查询

常用查询：

- 最近失败请求；
- 某任务完整时间线；
- 某 Agent 最近动作；
- 当前 open issue；
- 当前 stale context；
- 当前冲突任务。

## 7. 事件审计

关键命令必须可追溯：

- claim；
- freeze；
- submit changeset；
- submit test run；
- approve；
- complete。
