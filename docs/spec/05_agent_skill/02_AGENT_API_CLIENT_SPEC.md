# Agent API Client 设计

> 版本：v0.3

## 1. Client 目标

为本地 Agent 提供稳定方法，避免每个 Agent 直接拼 HTTP 请求。

## 2. Client 配置

```json
{
  "baseUrl": "http://localhost:3000/api/v1",
  "apiKey": "AGENT_BOUND_API_KEY",
  "timeoutMs": 30000
}
```

## 3. 请求封装

每个请求自动带：

```http
Authorization: Bearer <apiKey>
X-Request-Id
Idempotency-Key
```

API Key 只允许出现在 `Authorization: Bearer` 头中，禁止拼入 URL、query、请求体或日志。Agent 身份与项目角色来自 API Key 的可信绑定；`X-Agent-*` 不参与认证或授权。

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
| 403 | SELF_REVIEW_FORBIDDEN | SelfReviewForbiddenError | 不得评审自己提交的 Revision，换评审人 |
| 400/422 | VALIDATION_FAILED | ValidationError | 修正参数后重试 |
| 409 | VERSION_CONFLICT | VersionConflictError | 重新拉取、合并、再提交，不得覆盖 |
| 409 | TASK_ALREADY_CLAIMED | TaskAlreadyClaimedError | 调 get_next_actions 换任务，不得强抢 |
| 409 | LEASE_EXPIRED | LeaseExpiredError | 重新 claim 成功后再继续 |
| 409 | WORK_ASSIGNMENT_LEASE_EXPIRED | LeaseExpiredError | 非开发工作占用已过期，重新 claim_next_work |
| 409 | CONTEXT_STALE | ContextSnapshotStaleError | 重新 get_context_package 并确认后再提交 |
| 409 | INVALID_STATE_TRANSITION | InvalidStateTransitionError | 先 get_task 确认当前状态 |
| 409 | REVIEW_ROUND_OPEN | ReviewRoundOpenError | 复用当前 open Review Round，不要重复 submit-review |
| 409 | REVISION_NOT_FOUND | RevisionNotFoundError | 先补齐/重新获取当前不可变 Revision |
| 409 | COMPLETION_CHECK_FAILED | CompletionCheckFailedError | 按返回的 missing conditions 补齐 |
| 409 | CONFLICT_DETECTED | ConflictDetectedError | 查看 graph conflicts，协调后再提交 |

所有 HTTP 响应异常都必须通过 `CollabError.http_status` 暴露原始 HTTP 状态码；异常
`message`、`details` 和字符串表示必须脱敏，不得包含 API Key。网络层尚未收到 HTTP
响应时 `http_status` 为 `None`。

## 6. Python 伪代码

```python
class CollabClient:
    def __init__(self, base_url, api_key):
        self.base_url = base_url
        self.api_key = api_key

    def request(self, method, path, json=None, idempotency_key=None):
        headers = {
            "Authorization": f"Bearer {self.api_key}",
            "X-Request-Id": new_uuid(),
        }
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key
        # send HTTP request, parse unified response, raise typed errors
```

## 7. 方法签名建议

与 `SKILL.md` v0.4 方法映射表保持一致：

```python
# 可信 Agent 身份
create_agent_identity(name, role)
list_agent_identities(page=1, page_size=20)
create_agent_api_key(agent_id, name, scopes, project_ids, expires_at)
assign_project_agent_role(project_id, agent_id, role)
list_project_agent_roles(project_id)

# 文档与契约
create_requirement(project_id, title, summary, markdown, structured_json, repository_ids=None)
get_requirement(requirement_id)
update_requirement(requirement_id, version, markdown, structured_json)
get_requirement_context(requirement_id)                   # GET /agent/requirements/{requirementId}/context
submit_workflow_stage_review(scope_type, scope_id, stage, completion_summary=None, checklist=None, evidence_refs=None, structured_evidence=None)
submit_requirement_stage_review(requirement_id, stage, completion_summary=None, checklist=None, evidence_refs=None, structured_evidence=None)
get_requirement_stage_review_summary(requirement_id, stage)
get_requirement_stage_gate(requirement_id, stage)
create_feature(project_id, requirement_ids, title, summary, markdown, structured_json)
get_feature(feature_id)
update_feature(feature_id, version, markdown, structured_json)
create_design_doc(project_id, feature_ids, title, summary, markdown, structured_json)
get_design_doc(design_doc_id)
update_design_doc(design_doc_id, version, markdown, structured_json)
submit_design_for_review(design_doc_id)
freeze_design(design_doc_id)                              # POST /design-docs/{id}/freeze
create_contract(project_id, design_doc_id, contract_type, name, schema_json, markdown="")
get_contract(contract_id)
get_contract_baseline(contract_baseline_id)               # GET /contract-baselines/{id}
submit_contract_for_review(contract_id)
freeze_contract(contract_id)

# 任务与租约
create_task(project_id, requirement_ids, feature_ids, design_doc_ids, title, goal, boundary, impact_areas, completion_criteria, contract_baseline_ids=None)
update_task(task_id, version, ..., feature_ids=None, requirement_ids=None, design_doc_ids=None, contract_links=None)
delete_task(task_id, version, idempotency_key=None)        # DELETE JSON body + Idempotency-Key
get_task_gates(task_id)                                   # GET /tasks/{id}/gates
submit_task_stage_review(task_id, stage, completion_summary=None, checklist=None, evidence_refs=None, structured_evidence=None)
get_task_stage_review_summary(task_id, stage)
get_task_stage_gate(task_id, stage)
add_task_dependency(task_id, depends_on_task_id)          # POST /tasks/{id}/dependencies
claim_task(task_id, lease_minutes=120)
start_task(task_id)                                       # POST /tasks/{id}/start
heartbeat_lease(task_id)                                  # POST /tasks/{id}/lease/heartbeat
release_task(task_id, reason=None)                        # POST /tasks/{id}/release
reopen_task(task_id, reason)                              # POST /tasks/{id}/reopen
get_task(task_id)
complete_task(task_id)                                  # deprecated，仅旧客户端兼容；六阶段主流程不调用
get_context_package(task_id)                              # 含 runnerAttestations 最小可信链
get_next_actions(task_id)                                 # GET /agent/tasks/{taskId}/next-actions

# Agent 工作池（真实 scope/stage/target 只从服务端响应读取）
get_work_queue(project_id, work_types=None, readiness=None)
claim_next_work(project_id, work_types=None, target_id=None, lease_minutes=None, note=None)
claim_review_assignment(project_id, target_id, review_round_id, lease_minutes=60, note=None)
complete_work_assignment(assignment_id)
heartbeat_work_assignment(assignment_id, lease_minutes=60)
release_work_assignment(assignment_id)

# 开发提交
submit_changeset(task_id, context_snapshot_id, repository_id, branch, head_commit_sha, diff_summary, changed_areas=None, override_out_of_scope=False)
list_changesets(task_id)                                  # GET /tasks/{id}/changesets

# 测试
create_test_case(task_id, title, steps, expected_result, acceptance_criteria_id=None)
submit_test_run(task_id, test_case_id, changeset_id, status, actual_result, failure_reason=None, reproduce_command=None, logs=None)
list_test_runs(task_id)                                   # GET /tasks/{id}/test-runs
submit_test_evidence(test_run_id, evidence_type, content) # POST /test-runs/{id}/evidences

# 评审与 Issue
get_current_review_round(target_type, target_id, target_stage=None)  # Feature/ChangeSet 当前轮次在本地拒绝
list_reviews(target_type, target_id, page=1, page_size=20, target_stage=None)
submit_review(review_round_id, status, comments=None, comments_json=None)
create_issue(project_id, task_id, title, description, severity, source)
get_issue(issue_id)
get_open_issues()                                         # GET /agent/issues/open
resolve_issue(issue_id, resolution, fixed_changeset_id=None, evidence_refs=None)
verify_issue(issue_id, passed, evidence_refs, note=None)  # evidence_refs 至少一项
close_issue(issue_id, reason=None, note=None)              # 风险裁决 reason 与 note 必须成对提供

# 可信 Runner
create_trusted_runner(project_id, name, capabilities, key_id, public_key_pem, signing_key_expires_at, api_key_name, api_key_expires_at)
list_trusted_runners(project_id)
revoke_trusted_runner(runner_id)
claim_runner_job(lease_seconds=300)                        # 204 时返回 None
heartbeat_runner_job(job_id, lease_seconds=300)
get_runner_job_environment_credentials(job_id, nonce)
build_runner_attestation_payload(job, *, exit_code, checks, artifact_hashes, summary=None, logs=None, run_url=None, actual_result=None, failure_reason=None)
canonicalize_runner_payload(payload)                       # 返回 canonical JSON UTF-8 bytes
sign_runner_payload(payload, signer)                       # signer(bytes) -> Ed25519 原始 64 bytes；返回标准 Base64
build_runner_completion_request(key_id, payload, signer)   # 返回 {keyId, payload, signature}
complete_runner_job(job_id, key_id, payload, signature)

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

工作池项必须携带可机器判定的真实目标：Requirement 只允许 `analysis/design/split`，Task 只允许
`development/verification/acceptance`；Review 工作还必须携带 `reviewRoundId`。后端领取请求只支持工作池
公开的过滤字段，Client 不得把展示文案或 prompt 解析成目标参数。领取后发现 scope/stage 不符合当前角色时，
必须使用响应中的 assignmentId 显式 release，不能继续执行错误领域命令。

`get_current_review_round` 只接受 Requirement analysis（不传 stage）、Requirement design/split、Task
development/verification/acceptance 以及无 stage 的 DesignDoc/Contract。Migration 043/044 已永久关闭并禁止
Feature/ChangeSet open ReviewRound，客户端必须在网络请求前拒绝；迁移前关闭历史仅通过 `list_reviews` 和
三个 Feature 历史审计 GET 读取。

`submit_workflow_stage_review` 只接受两组合法组合：Requirement 的 `analysis/design/split` 和 Task 的
`development/verification/acceptance`。非 analysis 的四个可选参数序列化为
`completionSummary/checklist/evidenceRefs/structuredEvidence`；所有参数均为 `None` 时不发送 request body。
任一字段出现时，服务端把该对象固化到 `snapshot.stageSubmission` 并纳入证据 hash。客户端不得把这些字段
当作领域 Gate 的替代物。Requirement analysis 直接绑定原生 Requirement Revision；Client 应在发请求前拒绝
附加完成证据，并提示调用方先用 `update_requirement` 写入 Markdown/structuredJson、生成新版本后再提交。

队列 readiness 由领域 evidence 和当前 active assignment 共同派生；
`blockedBy.code=PRIOR_WORK_ASSIGNMENT_ACTIVE` 在前序 assignment 完成、释放或过期后解除，不要求查询或
证明历史 completed receipt。claim 响应的结构化 scope/stage/target 是客户端职责真源；项目自定义 prompt
即使遗漏 `{{instructions}}` 也会被服务端追加系统强制步骤，但 Client 不能只信 prompt。

非开发 assignment 的默认领取 TTL 为 60 分钟。长耗时工作调用
`heartbeat_work_assignment(assignment_id, lease_minutes=60)`，客户端为每次逻辑心跳生成一个
`Idempotency-Key` 并在网络重试中复用；服务端返回 `heartbeatAt` 与新的 `expiresAt`。只有领取时的精确
Principal 且仍具备该工种能力可以续期，`WORK_ASSIGNMENT_LEASE_EXPIRED` 映射到 `LeaseExpiredError`；
过期后必须重新 `claim_next_work`，不能重试旧 assignment 使其复活。

### 7.1 Trusted Runner 本地 payload/signing helper

Runner helper 是纯本地函数，不发 HTTP 请求，也不接收私钥对象或私钥 bytes：

- `build_runner_attestation_payload` 从 claim response 复制 `id/nonce/specDigest/commitSha`，把
  `exit_code/checks` 和可选结果字段包装为唯一的 `results` object；
- 环境为 `null` 或精确 `{id, generation}`，不得把 claim-only 的 snapshot/credentials 字段签入；
- `artifact_hashes` 是必传 mapping；空集合写 `{}`，每个值必须是带算法前缀的 sha256/sha512 digest；
- checks 至少一项、名称不重名，并覆盖 claim 的 `expectedChecks`；payload 只允许有限 JSON 值；
- `canonicalize_runner_payload` 对对象 key 递归按服务端 JavaScript UTF-16 次序排列、数组保序、无额外
  空白，并返回 UTF-8 bytes；
- `sign_runner_payload` 只把上述 bytes 交给 `signer`，要求返回 Ed25519 原始 64 bytes，再编码为标准
  Base64；签名器异常必须固定化，不回显 provider/key 信息；
- `build_runner_completion_request` 返回可直接拆给 `complete_runner_job` 的 `{keyId,payload,signature}`，
  但调用方仍不得记录其中 nonce 或 canonical payload。

Runner Job 租约/nonce 失效后必须丢弃已构建请求并重新 claim；不能只更换 signature 重放旧 payload。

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
