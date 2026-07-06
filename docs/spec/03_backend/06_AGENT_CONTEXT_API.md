# Agent Context API 设计

> 版本：v0.3

## 1. 设计目标

Agent 开发任务前，不能只读取任务本身，必须读取完整上下文包。Context Package 是系统给 Agent 的“事实快照”。

## 2. 接口

```http
GET /api/v1/agent/tasks/{taskId}/context-package
```

## 3. 返回结构

```json
{
  "success": true,
  "data": {
    "contextSnapshotId": "ctx_001",
    "task": {},
    "requirements": [],
    "features": [],
    "designDocs": [],
    "contracts": [],
    "repositories": [],
    "dependencies": [],
    "blockedBy": [],
    "impactAreas": [],
    "relatedTasks": [],
    "changesets": [],
    "testCases": [],
    "testRuns": [],
    "reviews": [],
    "issues": [],
    "changeRequests": [],
    "decisions": [],
    "timeline": [],
    "constraints": {
      "allowedImpactAreas": [],
      "forbiddenChanges": [],
      "mustPassChecks": [],
      "contextVersions": []
    }
  }
}
```

## 4. 上下文内容要求

### 4.1 task

必须包含：

- task id；
- 标题；
- 目标；
- 边界；
- 影响范围；
- 完成标准；
- 当前状态；
- 当前版本。

### 4.2 requirements

必须包含：

- 需求 Markdown；
- 结构化需求；
- 验收标准；
- 当前版本。

### 4.3 features

必须包含：

- 功能点说明；
- 绑定的验收标准；
- 当前版本。

### 4.4 designDocs

必须包含：

- 设计 Markdown；
- 结构化设计；
- 设计版本；
- 是否冻结。

### 4.5 contracts

必须包含：

- API Contract；
- Data Contract；
- Page Contract；
- Job Contract；
- contract version；
- contract status。

### 4.6 dependencies

必须包含：

- 前置任务；
- 后置任务；
- 冲突任务；
- 阻塞任务；
- 任务状态。

### 4.7 constraints

用于约束 Agent 行为。字段名以本文档为准（canonical）：`mustPassChecks`、`constraints.contextVersions`，OpenAPI 的 ContextPackageResponse 与此对齐：

```json
{
  "allowedImpactAreas": [
    "api:POST:/api/orders/{orderId}/pay",
    "class:OrderPayController"
  ],
  "forbiddenChanges": [
    "不要修改支付页 UI",
    "不要修改退款逻辑"
  ],
  "mustPassChecks": [
    "required_tests_passed",
    "code_review_approved"
  ],
  "contextVersions": [
    {
      "entityType": "design_doc",
      "entityId": "design_001",
      "version": 4
    }
  ]
}
```

## 5. Context Snapshot

服务端返回 Context Package 时，应保存一个 ContextSnapshot：

```json
{
  "requirementVersions": [],
  "featureVersions": [],
  "designVersions": [],
  "contractVersions": [],
  "taskVersion": 1,
  "generatedAt": "2026-06-29T10:00:00Z"
}
```

Agent 提交 ChangeSet 时必须带上 `contextSnapshotId`。

## 6. 上下文过期判断

如果以下对象版本发生变化，则 ContextSnapshot 可能过期：

- requirement；
- feature；
- design；
- contract；
- task；
- dependent task completion status。

系统应返回：

```json
{
  "code": "CONTEXT_SNAPSHOT_STALE",
  "message": "你的开发上下文已过期，请重新获取 Context Package"
}
```

或者允许 Agent 提交但标记为 stale，需要人工确认。

## 7. Next Actions API

```http
GET /api/v1/agent/tasks/{taskId}/next-actions
```

示例返回：

```json
{
  "taskId": "task_001",
  "currentStatus": "test_failed",
  "allowedActions": [
    "get_failed_tests",
    "submit_changeset",
    "create_change_request"
  ],
  "recommendedAction": "get_failed_tests",
  "reasons": [
    "存在失败的 required test",
    "任务不能完成，需先修复或解释失败原因"
  ]
}
```

动作与接口映射：`get_failed_tests` 指向 `GET /tasks/{id}/test-runs?status=failed`；`submit_changeset` 指向 `POST /tasks/{id}/changesets`；`create_change_request` 指向 `POST /change-requests`。

## 8. Claimable Tasks API

```http
GET /api/v1/agent/tasks/claimable?projectId=project_001
```

只返回满足以下条件的任务：

- status = ready；
- 无有效租约；
- 前置依赖已完成；
- 无 critical/high open Issue；
- 无严重冲突；
- Context 可以生成。

## 9. 需求级上下文包 API

```http
GET /api/v1/agent/requirements/{requirementId}/context
```

需求级上下文包，供设计 Agent 与任务拆分 Agent 使用（此时尚无任务可 claim）。返回内容：

- requirement：需求正文、结构化需求、验收标准、当前版本；
- repositories：需求关联仓库及 code map；
- features：已拆出的功能点及状态；
- designDocs / contracts：已有设计与契约（含版本、是否冻结）；
- tasks：已拆出的任务及状态（供拆分 Agent 去重）;
- openIssues / changeRequests / decisions / timeline：需求范围内的未决事项与历史决策。

该接口是只读聚合，不生成 ContextSnapshot；开发 Agent 领取具体任务后仍必须调用任务级 context-package。

## 10. Agent 使用建议

Agent 开发前必须：

1. claim task；
2. get context package；
3. 检查 allowedImpactAreas；
4. 开发；
5. submit changeset；
6. 根据 next-actions 继续测试或等待评审。
