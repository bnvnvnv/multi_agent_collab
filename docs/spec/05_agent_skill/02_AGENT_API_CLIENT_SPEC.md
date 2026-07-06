# Agent API Client 设计

> 版本：v0.2

## 1. Client 目标

为本地 Agent 提供稳定方法，避免每个 Agent 直接拼 HTTP 请求。

## 2. Client 配置

```json
{
  "baseUrl": "http://localhost:3000/api/v1",
  "apiKey": "YOUR_API_KEY",
  "agentName": "local-dev-agent",
  "agentRole": "developer",
  "agentVersion": "0.2.0",
  "timeoutMs": 30000
}
```

## 3. 请求封装

每个请求自动带：

```http
Authorization: Bearer <apiKey>
X-Agent-Name
X-Agent-Role
X-Agent-Version
X-Request-Id
Idempotency-Key
```

API Key 只允许出现在 `Authorization: Bearer` 头中，禁止拼入 URL、query、请求体或日志。

## 4. 分页约定

所有 list 类方法统一支持分页参数：

- 请求：`page`（从 1 开始，默认 1）、`pageSize`（默认 20）；
- 响应：包含 `total`、`page`、`pageSize` 和数据列表。

```python
list_requirements(project_id, status=None, page=1, page_size=20)
# 响应: { "items": [...], "total": 42, "page": 1, "pageSize": 20 }
```

`GET /timeline` 额外支持 `projectId` / `actorAccountId` / `actorApiKeyId` / `from` / `to` 过滤，同样分页。

## 5. 错误处理

Client 应把统一响应中的错误码映射为明确异常：

| HTTP 状态 | 错误码 | 异常类型 | 处理建议 |
| --- | --- | --- | --- |
| 401 | UNAUTHORIZED | UnauthorizedError | 检查 API Key，不重试 |
| 403 | FORBIDDEN | ForbiddenError | 无权限，不重试 |
| 403 | SELF_REVIEW_FORBIDDEN | SelfReviewForbiddenError | 不得测试/评审/approve 自己的提交，换评审人 |
| 400/422 | VALIDATION_FAILED | ValidationError | 修正参数后重试 |
| 409 | VERSION_CONFLICT | VersionConflictError | 重新拉取、合并、再提交，不得覆盖 |
| 409 | TASK_ALREADY_CLAIMED | TaskAlreadyClaimedError | 调 get_next_actions 换任务，不得强抢 |
| 409 | LEASE_EXPIRED | LeaseExpiredError | 重新 claim 成功后再继续 |
| 409 | CONTEXT_STALE | ContextSnapshotStaleError | 重新 get_context_package 并确认后再提交 |
| 409 | INVALID_STATE_TRANSITION | InvalidStateTransitionError | 先 get_task 确认当前状态 |
| 409 | COMPLETION_CHECK_FAILED | CompletionCheckFailedError | 按返回的 missing conditions 补齐 |
| 409 | CONFLICT_DETECTED | ConflictDetectedError | 查看 graph conflicts，协调后再提交 |

## 6. Python 伪代码

```python
class CollabClient:
    def __init__(self, base_url, api_key, agent_name, agent_role, agent_version):
        self.base_url = base_url
        self.api_key = api_key
        self.agent_name = agent_name
        self.agent_role = agent_role
        self.agent_version = agent_version

    def request(self, method, path, json=None, idempotency_key=None):
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "X-Agent-Name": self.agent_name,
            "X-Agent-Role": self.agent_role,
            "X-Agent-Version": self.agent_version,
            "X-Request-Id": new_uuid(),
        }
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key
        # send HTTP request, parse unified response, raise typed errors
```

## 7. 方法签名建议

与 `SKILL.md` v0.2 方法映射表保持一致：

```python
# 文档与契约
create_requirement(project_id, title, summary, markdown, structured_json, repository_ids=None)
get_requirement(requirement_id)
update_requirement(requirement_id, version, markdown, structured_json)
submit_requirement_for_review(requirement_id)
approve_requirement(requirement_id)                       # POST /requirements/{id}/approve
get_requirement_context(requirement_id)                   # GET /agent/requirements/{requirementId}/context
create_feature(project_id, requirement_ids, title, summary, markdown, structured_json)
get_feature(feature_id)
update_feature(feature_id, version, markdown, structured_json)
create_design_doc(project_id, feature_ids, title, summary, markdown, structured_json)
get_design_doc(design_doc_id)
update_design_doc(design_doc_id, version, markdown, structured_json)
submit_design_for_review(design_doc_id)
approve_design(design_doc_id)                             # POST /design-docs/{id}/approve
create_contract(project_id, design_doc_id, contract_type, name, schema_json, markdown="")
get_contract(contract_id)
freeze_contract(contract_id)

# 任务与租约
create_task(project_id, requirement_ids, feature_ids, design_doc_ids, title, goal, boundary, impact_areas, completion_criteria)
submit_task_for_review(task_id)
approve_task(task_id)                                     # POST /tasks/{id}/approve
add_task_dependency(task_id, depends_on_task_id)          # POST /tasks/{id}/dependencies
claim_task(task_id, lease_minutes=120)
start_task(task_id)                                       # POST /tasks/{id}/start
heartbeat_lease(task_id)                                  # POST /tasks/{id}/lease/heartbeat
release_task(task_id, reason=None)                        # POST /tasks/{id}/release
reopen_task(task_id, reason)                              # POST /tasks/{id}/reopen
get_task(task_id)
complete_task(task_id)
get_context_package(task_id)                              # GET /agent/tasks/{taskId}/context-package
get_next_actions(project_id=None, task_id=None)           # GET /agent/tasks/next-actions

# 开发提交
submit_changeset(task_id, context_snapshot_id, repository_id, branch, commits, diff_summary, changed_files, changed_areas, pull_request=None, ci_status=None)
list_changesets(task_id)                                  # GET /tasks/{id}/changesets

# 测试
create_test_case(task_id, title, steps, expected_result, acceptance_criteria_id=None)
submit_test_run(task_id, test_case_id, changeset_id, status, actual_result, failure_reason=None, reproduce_command=None, logs=None)
list_test_runs(task_id)                                   # GET /tasks/{id}/test-runs
submit_test_evidence(test_run_id, evidence_type, content) # POST /test-runs/{id}/evidences

# 评审与 Issue
submit_review(target_type, target_id, target_version, status, comments, comments_json=None)
create_issue(project_id, task_id, title, description, severity, source)
get_issue(issue_id)
get_open_issues()                                         # GET /agent/issues/open
resolve_issue(issue_id, resolution)                       # POST /issues/{id}/resolve
verify_issue(issue_id, passed, note=None)                 # POST /issues/{id}/verify
close_issue(issue_id)                                     # POST /issues/{id}/close

# 变更
create_change_request(project_id, title, description, reason, affected_targets)
get_change_request(change_request_id)
analyze_change_request(change_request_id)
accept_change_request(change_request_id)
reject_change_request(change_request_id)
implement_change_request(change_request_id)
close_change_request(change_request_id)

# 协调与观测
get_conflicts(project_id)                                 # GET /graph/projects/{id}/conflicts
get_timeline(project_id=None, actor_account_id=None, actor_api_key_id=None, from_time=None, to_time=None, page=1, page_size=20)
```

## 8. 重试策略

可重试：

- 网络超时；
- 502；
- 503；
- 504。

不可盲目重试：

- 400；
- 401；
- 403；
- 409；
- 422。

创建类重试必须使用相同 Idempotency-Key。

## 9. 日志

Client 日志必须脱敏：

- 不打印 API Key；
- 不打印敏感测试数据；
- 打印 requestId；
- 打印 targetId 和 action。

## 10. 本地缓存

可缓存：

- project list；
- repository list；
- contract list。

不可长期缓存：

- task context；
- next actions；
- issue list；
- status。

Context Package 必须以服务端返回为准。
