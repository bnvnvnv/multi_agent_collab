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
    "contracts": [
      {
        "id": "contract_001",
        "version": 4,
        "status": "frozen",
        "baseline": {
          "id": "baseline_001",
          "revisionId": "contract_revision_004",
          "revisionNumber": 4,
          "contentHash": "sha256:...",
          "status": "active"
        }
      }
    ],
    "repositories": [],
    "dependencies": [],
    "blockedBy": [],
    "impactAreas": [],
    "relatedTasks": [],
    "changesets": [],
    "testCases": [],
    "testRuns": [],
    "runnerAttestations": [],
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

兼容检查名 `code_review_approved` 表示 Task development ReviewRound 当前有效批准。ChangeSet 不创建独立
ReviewRound；其 `reviewStatus=approved` 只是 development 结论投影。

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
- contract status；
- 对任务显式绑定的 Contract，必须包含 `baseline.id`、`revisionId`、`revisionNumber`、`contentHash` 和 `status`；
- 同设计下仅作为背景返回、但未被任务绑定的 Contract 可以没有 `baseline`，Agent 不得据此实现任务契约。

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
    },
    {
      "entityType": "contract",
      "entityId": "contract_001",
      "version": 4,
      "baselineId": "baseline_001",
      "contentHash": "sha256:..."
    }
  ]
}
```

### 4.8 可信执行证据

`testRuns` 必须直接返回 `executedCommitSha`、`attestationId` 和 `trustStatus`。`runnerAttestations`
按任务返回可核对的最小信任链：Runner、签名 Key fingerprint、Job 类型、ChangeSet/TestCase/commit 绑定、
CI Run/TestRun 投影、payload hash、验证时间及可选撤销记录。接口禁止返回签名、公钥或任何私钥材料。

评审和验收 Agent 必须使用 `trustStatus` 判断当前证据，不能把存在 attestation id 等同于仍可信；
`revoked` 证据只用于审计历史，不得满足完成门禁。

## 5. Context Snapshot

服务端返回 Context Package 时，应保存一个 ContextSnapshot：

```json
{
  "taskId": "task_001",
  "taskVersion": 1,
  "requirementVersions": {
    "requirement_001": 3
  },
  "designVersions": {
    "design_001": 4
  },
  "contractBaselines": {
    "contract_001": {
      "baselineId": "baseline_001",
      "revisionId": "contract_revision_004",
      "revisionNumber": 4,
      "contentHash": "sha256:..."
    }
  }
}
```

Agent 提交 ChangeSet 时必须带上 `contextSnapshotId`。

## 6. 上下文过期判断

如果以下对象版本发生变化，则 ContextSnapshot 可能过期：

- requirement；
- design；
- 任务绑定的 Contract Baseline id、Revision id/number 或 content hash；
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

## 7. Task Gates API

```http
GET /api/v1/tasks/{taskId}/gates
```

该接口与命令端点共享裁决逻辑，返回 `claim`、`completion`。每组均包含：

```json
{
  "passed": false,
  "checks": [
    {
      "code": "contract_baselines_active",
      "passed": false,
      "details": {}
    }
  ],
  "missingConditions": ["contract_baselines_active"]
}
```

Agent 在领取任务和提交 acceptance 前应读取对应 Gate；TaskContract 完整性由 Requirement split
Revision 统一裁决，split 当前批准后 Task 才原子进入 `ready`。acceptance 提交与批准仍会在事务内
重新计算，查询结果不是授权令牌。

## 8. Next Actions API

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

## 9. Claimable Tasks API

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

## 10. 需求级上下文包 API

```http
GET /api/v1/agent/requirements/{requirementId}/context
```

需求级上下文包，供设计 Agent 与任务拆分 Agent 使用（此时尚无任务可 claim）。返回内容：

- requirement：需求正文、结构化需求、验收标准、当前版本；
- repositories：需求关联仓库及 code map；
- features：已拆出的功能点及状态；
- designDocs / contracts：已有设计与契约（含版本、是否冻结）；需求级聚合不替代任务级 Baseline 绑定；
- tasks：已拆出的任务及状态（供拆分 Agent 去重）;
- openIssues / changeRequests / decisions / timeline：需求范围内的未决事项与历史决策。

该接口是只读聚合，不生成 ContextSnapshot；开发 Agent 领取具体任务后仍必须调用任务级 context-package。

## 11. Agent 使用建议

Agent 开发前必须：

1. claim task；
2. get context package；
3. 检查所有任务绑定 Contract 都有 active baseline，并记录其 hash；
4. 检查 allowedImpactAreas；
5. 开发；
6. submit changeset；
7. 根据 gates 与 next-actions 继续测试或等待评审。
