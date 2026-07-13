# 事件与时间线模型

版本：v0.2

> 本文件是全系统事件类型的唯一真源，前端画布与 SSE 推送均引用本清单。其他文档中出现的事件名必须与本清单一致。

## 1. 设计目标

时间线用于回答：

- 谁创建了需求？
- 谁修改了设计？
- 哪个 Agent 领取了任务？
- 哪个 commit 关联了任务？
- 哪个测试失败导致节点变红？
- 哪个评审打回了任务？
- 为什么需求状态变成 problem？
- 哪个 API Key 发起了动作？

## 2. TimelineEvent 字段

```json
{
  "id": "event_001",
  "projectId": "project_001",
  "eventType": "task.changeset_submitted",
  "targetType": "task",
  "targetId": "task_001",
  "actorAccountId": "acct_001",
  "actorApiKeyId": "key_001",
  "actorAgentId": "agent_001",
  "actorDisplayName": "张三 / local-dev-agent",
  "summary": "提交 ChangeSet changeset_001",
  "payload": {},
  "requestId": "req_xxx",
  "idempotencyKey": "idem_xxx",
  "createdAt": "2026-06-29T10:00:00Z"
}
```

## 3. 事件类型

### Requirement

```text
requirement.created
requirement.updated
requirement.submitted_for_review
requirement.approved
requirement.changes_requested
requirement.status_changed
requirement.completed
```

### Feature

```text
feature.created
feature.updated
feature.approved
feature.status_changed
```

### Design

```text
design.created
design.updated
design.submitted_for_review
design.approved
design.changes_requested
design.frozen
design.deprecated
```

### Contract

```text
contract.created
contract.updated
contract.approved
contract.changes_requested
contract.frozen
contract.change_pending
contract.deprecated
```

说明：`contract.changes_requested` 表示契约评审打回；`contract.change_pending` 表示冻结后进入变更流程（旧名 contract.change_requested 已废弃）。

### Task

```text
task.created
task.updated
task.submitted_for_review
task.approved
task.claimed
task.released
task.started
task.blocked
task.unblocked
task.changeset_submitted
task.test_failed
task.review_failed
task.completed
task.reopened
task.lease_expired
task.context_stale
```

`task.submitted_for_review` 仅用于迁移前历史事件；新流程不再逐 Task 提交契约评审。`task.approved` 表示
Requirement split 当前批准后 Task 被原子释放到 `ready`，同时兼容历史 Task ReviewRound 批准记录。

说明：`task.reopened` 事件名保留（对应 done 状态经 reopen 动作回到 ready），但状态机中不存在 reopened 状态。

### ChangeSet

```text
changeset.created
changeset.submitted
changeset.commit_attached
changeset.pr_attached
changeset.ci_passed
changeset.ci_failed
changeset.reviewed
```

`changeset.reviewed` 仅表示 Task development ReviewRound 终态结论投影到当前 ChangeSet 的审计事件；新流程不
创建 target=changeset 的 ReviewRound。迁移前历史事件继续可读。

### Test

```text
test_case.created
test_case.updated
test_run.submitted
test_run.passed
test_run.failed
test_evidence.attached
```

### Review / Issue / Change

```text
review.created
review.approved
review.changes_requested
issue.created
issue.resolved
issue.verified
issue.closed
change_request.created
change_request.accepted
change_request.rejected
```

说明：评审结果事件统一使用 `review.approved` / `review.changes_requested`，旧事件名 `review.completed` 已废弃，禁止使用。

### Decision

```text
decision.created
decision.updated
```

### Conflict

```text
conflict.detected
conflict.resolved
```

### Agent

```text
agent.online
agent.offline
work.claimed
work.heartbeat
work.completed
work.released
```

`work.*` 记录非开发 Agent 工作占用的生命周期；开发任务租约继续使用 `task.*`。`work.heartbeat`
只表示仍活跃 assignment 的租约已续期，不代表领域工作完成，也不能复活已过期占用。

### Trusted Runner

```text
runner.registered
runner.revoked
runner_job.created
runner_job.claimed
runner_job.cancelled
runner_job.environment_credentials_issued
runner_attestation.verified
runner_attestation.trust_revoked
```

`runner_job.cancelled` 由项目关闭 CI 或 Runner 撤销触发。旧 Job 保持终态；后续重新开启 CI
必须以新的项目 `ciPolicyRevision` 创建新 Job，禁止复活旧 claim 或 nonce。

### Canvas

```text
canvas.node.moved
```

### Realtime Collaboration（仅 Outbox/SSE）

```text
document.editors.changed
```

`document.editors.changed` 是短生命周期协作状态，不写入 Timeline。每次 acquire、heartbeat、
release 或 TTL 过期清理后，在同一数据库事务中写入 `event_outbox`。payload 必须是项目级全量快照，
使断线重连或乱序防护后的客户端可以直接覆盖本地状态：

```json
{
  "eventType": "document.editors.changed",
  "projectId": "project-uuid",
  "ttlSeconds": 90,
  "editors": [
    {
      "editorSessionId": "session-uuid",
      "documentType": "design_doc",
      "documentId": "document-uuid",
      "editor": {
        "accountId": "account-uuid",
        "accountName": "Alice",
        "apiKeyId": "api-key-uuid",
        "agentId": null,
        "agentName": null,
        "agentRole": null
      },
      "acquiredAt": "2026-07-11T10:00:00Z",
      "heartbeatAt": "2026-07-11T10:00:30Z",
      "expiresAt": "2026-07-11T10:02:00Z"
    }
  ]
}
```

## 4. Outbox Pattern

关键写操作应当：

1. 在业务事务中写入业务表；
2. 在同一事务中写入 timeline_event；
3. 在同一事务中写入 event_outbox；
4. 异步 worker 发布到 SSE/WebSocket。

在线状态、文档编辑软锁等短生命周期协作投影只执行第 1、3、4 步，不创建 TimelineEvent；
其历史不属于项目交付审计事实。

这样可以保证状态变化和事件不丢失。

## 5. 时间线视图

### 5.1 对象时间线

```http
GET /api/v1/timeline?targetType=task&targetId=task_001
```

### 5.2 项目时间线

```http
GET /api/v1/projects/{projectId}/timeline
```

### 5.3 Agent 时间线

```http
GET /api/v1/agents/{agentId}/timeline
```

## 6. 审计与时间线区别

- Timeline：给用户和 Agent 查看协作过程。
- Audit Log：用于安全审计、权限追踪和合规。

可以共用部分字段，但建议分表。
