# API 设计说明

> 版本：v0.2

## 1. API 原则

- 统一前缀：`/api/v1`
- 统一 JSON 响应；
- 写操作必须鉴权；
- 创建类接口支持 `Idempotency-Key`；
- 状态流转使用 workflow command；
- CRUD 和 workflow API 分离；
- Agent 使用聚合 Context API；
- 所有关键写操作写入 TimelineEvent；
- 所有创建操作返回 `201`，所有操作定义 `400/401/403/404/409` 错误响应（统一 ErrorResponse，含 code/message/details）。

## 2. 请求头与鉴权

鉴权只走 `Authorization` 头：API Key 仅通过 `Authorization: Bearer <API_KEY>` 传递，禁止通过查询参数或自定义头传 key。浏览器端 SSE（EventSource 无法携带 Authorization 头）必须先调用 `POST /events/stream-token` 换取一次性短时 token 再订阅。服务端 actor 记录 `account_id + api_key_id + agent_identity_id`，响应只返回展示身份，不返回裸 key。

```http
Authorization: Bearer <API_KEY>
X-Agent-Name: local-dev-agent
X-Agent-Role: developer
X-Agent-Version: 0.1.0
X-Request-Id: <uuid>
Idempotency-Key: <uuid>
```

## 3. 统一响应格式

成功：

```json
{
  "success": true,
  "data": {},
  "error": null,
  "requestId": "req_xxx"
}
```

失败：

```json
{
  "success": false,
  "data": null,
  "error": {
    "code": "TASK_NOT_FOUND",
    "message": "任务不存在",
    "details": {}
  },
  "requestId": "req_xxx"
}
```

## 4. API 分类

端点清单与 `03_backend/05_OPENAPI.yaml` 完全对齐。

### 4.0 账户与 Key API

```text
POST /accounts
GET  /accounts/me
POST /api-keys
GET  /api-keys
DELETE /api-keys/{id}
GET  /projects/{id}/members
POST /projects/{id}/members
DELETE /projects/{id}/members/{accountId}
POST /events/stream-token
```

### 4.1 Entity API

用于对象 CRUD。

```text
POST/GET /projects
POST/GET /repositories
POST/GET /requirements、GET/PATCH /requirements/{id}
POST/GET /features、GET/PATCH /features/{id}
POST/GET /design-docs、GET/PATCH /design-docs/{id}
POST/GET /contracts、GET /contracts/{id}
POST/GET /tasks、GET/PATCH /tasks/{id}
POST/GET /tasks/{id}/changesets
POST /tasks/{id}/test-cases
POST/GET /tasks/{id}/test-runs
POST /tasks/{id}/dependencies
POST /test-runs/{id}/evidences
POST /reviews
POST/GET /issues、GET /issues/{id}
POST/GET /change-requests、GET /change-requests/{id}
/decisions
```

### 4.2 Workflow API

用于状态流转。

```text
/requirements/{id}/submit-review
/requirements/{id}/approve
/design-docs/{id}/submit-review
/design-docs/{id}/approve
/contracts/{id}/freeze
/tasks/{id}/submit-review
/tasks/{id}/approve
/tasks/{id}/claim
/tasks/{id}/start
/tasks/{id}/release
/tasks/{id}/lease/heartbeat
/tasks/{id}/changesets      （即提交 ChangeSet，替代旧的 /tasks/{id}/submit-changeset）
/tasks/{id}/complete
/tasks/{id}/reopen
/issues/{id}/resolve
/issues/{id}/verify
/issues/{id}/close
/change-requests/{id}/analyze
/change-requests/{id}/accept
/change-requests/{id}/reject
/change-requests/{id}/implement
/change-requests/{id}/close
```

### 4.3 Agent API

用于本地 Agent。

```text
/agent/tasks/claimable
/agent/tasks/{taskId}/context-package
/agent/tasks/{taskId}/next-actions
/agent/requirements/{requirementId}/context
/agent/issues/open
```

### 4.4 Graph API

用于协作图谱。

```text
/graph/requirements/{id}
/graph/tasks/{id}
/graph/projects/{id}/conflicts
```

### 4.5 Canvas API

用于画布。

```text
GET/POST /canvas/views
/canvas/views/{id}
PATCH /canvas/views/{id}/layout
PATCH /canvas/nodes/{id}      （保存节点位置）
/canvas/edges
```

### 4.6 Timeline API

```text
GET /timeline?projectId=&targetType=&targetId=&actorAccountId=&actorApiKeyId=&from=&to=&page=&pageSize=
```

### 4.7 任务拆分建议 API

用于任务拆分建议引擎（设计见 `02_architecture/09_TASK_SPLITTING_DESIGN.md`）。拆分建议返回的任务草案包含 goal / boundary（inScope/outOfScope）/ completionCriteria，与任务契约模型对齐，可直接用于 `POST /tasks` 创建任务。

```text
POST /design-docs/{id}/suggest-split     （生成任务拆分建议，按策略分组并给出推荐策略）
POST /tasks/assess-complexity            （任务复杂度评估，支持草稿评估）
POST /tasks/prioritize                   （批量优先级排序，返回可并行分组）
GET  /features/{id}/dependency-graph     （任务依赖图：节点、边、关键路径、可并行分组）
POST /features/{id}/validate-split       （拆分质量评审：too_large/missing_dependency 等）
GET  /task-templates                     （任务模板库）
POST /tasks/from-template                （基于模板创建任务）
GET  /agent/recommended-tasks            （推荐可领取任务，身份由鉴权头解析）
```

### 4.8 测试数据与环境 API

用于测试数据与环境子系统（设计见 `02_architecture/10_TEST_DATA_ENVIRONMENT_DESIGN.md`）。测试环境状态机：`available / in_use / recycling / maintenance / error`。领取者身份由 `Authorization: Bearer` 头识别，请求体不携带任何 key；领取响应不含凭证，凭证通过一次性接口获取：仅当前租约持有者可调用、每个租约周期仅一次（重复调用返回 409），环境释放或租约过期立即轮换失效，调用写入审计日志。

```text
POST/GET /test-cases/{id}/data-snapshots       （创建/列出测试数据快照）
POST /test-data/generate                       （批量生成测试数据，可保存为快照）
GET  /test-environments                        （列出测试环境，连接信息不含凭证）
POST /test-environments/claim                  （领取测试环境，available -> in_use）
POST /test-environments/{id}/apply-snapshot    （向环境应用数据快照）
GET  /test-environments/{id}/credentials       （一次性获取环境凭证）
POST /test-environments/{id}/release           （释放环境，经 recycling 回到 available）
POST /test-environments/{id}/lease/heartbeat   （环境租约心跳续期，避免过期自动回收）
POST/GET /test-runs/{id}/reproduction-package  （生成/获取测试复现包）
POST /test-runs/reproduce                      （使用复现包重放测试，生成新测试执行）
```

## 5. 错误码

| 错误码 | 说明 |
|---|---|
| UNAUTHORIZED | 未认证 |
| FORBIDDEN | 无权限 |
| NOT_FOUND | 对象不存在 |
| VERSION_CONFLICT | 版本冲突 |
| IDEMPOTENCY_CONFLICT | 幂等键冲突 |
| INVALID_STATE_TRANSITION | 非法状态流转 |
| CONTRACT_FROZEN | 契约已冻结 |
| TASK_NOT_READY | 任务不可领取 |
| TASK_ALREADY_CLAIMED | 任务已被领取 |
| LEASE_EXPIRED | 任务租约已过期（需重新 claim 或心跳续期） |
| CONTEXT_STALE | 任务上下文已过期（需重新获取 Context Package） |
| SELF_REVIEW_FORBIDDEN | 禁止评审自己提交的对象 |
| CONTEXT_SNAPSHOT_STALE | 上下文快照过期 |
| COMPLETION_CHECK_FAILED | 完成检查失败 |
| VALIDATION_ERROR | 请求参数错误 |
| CONFLICT_DETECTED | 发现影响范围冲突 |
| ENVIRONMENT_NOT_AVAILABLE | 无可用测试环境或环境已被领取 |
| ENVIRONMENT_LEASE_EXPIRED | 测试环境租约已过期（需重新领取或心跳续期） |
| CREDENTIALS_ALREADY_ISSUED | 本租约周期内环境凭证已领取（一次性获取，重复调用返回 409） |

## 6. 状态命令示例

### 6.1 领取任务

```http
POST /api/v1/tasks/{taskId}/claim
```

服务端检查：

- 任务状态为 ready；
- 没有有效租约；
- 依赖任务已完成；
- 没有阻塞 Issue；
- 没有严重冲突。

成功后：

- 创建 TaskLease；
- 生成 ContextSnapshot；
- 任务状态变为 claimed；
- 写入 TimelineEvent。

### 6.2 完成任务

```http
POST /api/v1/tasks/{taskId}/complete
```

服务端检查：

- 最新 ChangeSet 有效；
- Required TestRun 均通过；
- 代码 Review approved；
- 无 open high/critical Issue；
- ContextSnapshot 未过期；
- 依赖任务完成。

成功后：

- 任务状态变为 done；
- 写入 TimelineEvent；
- 重新计算 Feature 和 Requirement 状态。

## 7. 分页

列表接口统一支持：

```text
page
pageSize
sort
order
```

返回：

```json
{
  "items": [],
  "page": 1,
  "pageSize": 20,
  "total": 100
}
```

## 8. 乐观锁

文档修改必须传入 version：

```json
{
  "version": 3,
  "markdown": "..."
}
```

如果版本不一致，返回 `VERSION_CONFLICT`。

## 9. 幂等性

创建类接口推荐要求 `Idempotency-Key`。服务端对以下接口强制幂等：

- create requirement；
- create feature；
- create design；
- create task；
- submit changeset；
- submit test run；
- submit review；
- create issue。

## 10. OpenAPI

机器可读接口定义见：

`03_backend/05_OPENAPI.yaml`
