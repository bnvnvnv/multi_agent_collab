# collab_skill —— 多 Agent 协作系统本地 Skill（Python 客户端）

给本地 Agent（如 Claude Code）使用的协作系统标准接入客户端。**纯 Python 标准库实现，零第三方依赖，无需 pip install。**

完整协议真源：[`docs/spec/05_agent_skill/SKILL.md`](../docs/spec/05_agent_skill/SKILL.md)（方法映射表、通用规则、打回感知协议、禁止行为）。客户端规范细节见 [`02_AGENT_API_CLIENT_SPEC.md`](../docs/spec/05_agent_skill/02_AGENT_API_CLIENT_SPEC.md)，工作流协议见 [`01_AGENT_WORKFLOW_PROTOCOL.md`](../docs/spec/05_agent_skill/01_AGENT_WORKFLOW_PROTOCOL.md)。

## 目录结构

```
skill/
├── README.md                     # 本文档
└── python/
    ├── collab_skill/             # Python 包
    │   ├── __init__.py           # 导出 CollabClient 与所有异常
│   ├── client.py             # CollabClient（80+ 方法，全部带中文 docstring）
│   ├── errors.py             # 异常层级与错误码映射
│   ├── config.py             # 配置加载（文件 + 环境变量）
│   ├── runner.py             # Runner payload/canonical JSON/签名请求纯本地 builder
│   └── polling.py            # wait_for_action / watch_development_review 轮询辅助
    ├── config.example.json       # 配置示例（与 docs/spec/05_agent_skill 对齐）
    ├── smoke_online.py           # 在线冒烟脚本（后端运行时手动执行）
    └── tests/
        └── test_client_offline.py  # 离线单元测试（不需要后端）
```

## 安装与导入（sys.path 说明）

包不发布到 PyPI，直接把 `skill/python` 加入 `sys.path` 即可：

```python
import sys
sys.path.insert(0, r"E:\work\code\multi_agent_collab_system\skill\python")

from collab_skill import CollabClient
```

或者设置环境变量后直接运行：

```bash
# bash / Git Bash
export PYTHONPATH=/e/work/code/multi_agent_collab_system/skill/python
# PowerShell
$env:PYTHONPATH = "E:\work\code\multi_agent_collab_system\skill\python"
```

## 配置 API Key

三种方式，优先级：**构造参数 > 环境变量 > 配置文件 > 默认值**。

1. 构造参数：

```python
client = CollabClient(
    base_url="http://localhost:3000/api/v1",
    api_key="mac_xxx",                # 只经 Authorization: Bearer 头发送
    agent_name="my-dev-agent",        # X-Agent-Name
    agent_role="developer",           # X-Agent-Role: developer/tester/reviewer/...
)
```

2. 环境变量：`COLLAB_BASE_URL` / `COLLAB_API_KEY` / `COLLAB_AGENT_NAME` / `COLLAB_AGENT_ROLE`（可选 `COLLAB_AGENT_VERSION`、`COLLAB_TIMEOUT_MS`），然后 `CollabClient()` 无参构造。

3. 配置文件：复制 `python/config.example.json` 为 `config.json`，通过 `CollabClient(config_path="path/to/config.json")` 或环境变量 `COLLAB_SKILL_CONFIG=path/to/config.json` 指定；未指定时会尝试当前目录 `./config.json`。

仅在隔离开发/测试环境显式设置 `ALLOW_PUBLIC_ACCOUNT_REGISTRATION=true` 后，才可用公开注册端点拿初始
账户 Key（明文只返回这一次）：

```python
reg = CollabClient.create_account("http://localhost:3000/api/v1", "my-agent-account")
api_key = reg["apiKey"]["rawKey"]     # 立即保存；服务端只存哈希
```

生产环境公开注册必须关闭，首个账户走带 `X-Bootstrap-Token` 的一次性 Bootstrap；本客户端的
`create_account` 和 `smoke_online.py` 不替代生产 Bootstrap。

账户 Key 只用于管理身份。Agent 工作流应创建可信身份、签发绑定 Key，并由项目管理员分配项目角色：

```python
identity = account.create_agent_identity("export-dev", "developer")
bound = account.create_agent_api_key(
    identity["id"], "export-dev-key",
    scopes=["task:*", "changeset:*", "contract:*"],
    project_ids=[project_id],
    expires_at=future_expiry,  # 必须是未来的 RFC 3339 时间
)
owner.assign_project_agent_role(project_id, identity["id"], "developer")
dev = CollabClient(base_url=base_url, api_key=bound["rawKey"],
                   agent_name=identity["name"], agent_role="developer")
```

安全约定：API Key 只出现在 `Authorization: Bearer` 头，客户端日志与异常消息一律脱敏为 `mac_***`。
`X-Agent-Name` / `X-Agent-Role` 只是客户端元数据，服务端身份与权限只取自 Key 的 `boundAgentId` 和项目角色绑定。

## 异常处理

所有非 2xx 响应按错误码抛类型化异常（`collab_skill.errors`），未知码回落 `CollabError`：

| 异常 | 错误码 | 处理建议 |
| --- | --- | --- |
| `ValidationError` | VALIDATION_ERROR / VALIDATION_FAILED | 修正参数后重试 |
| `UnauthorizedError` | UNAUTHORIZED | 检查 API Key，不重试 |
| `ForbiddenError` | FORBIDDEN | 无权限，不重试 |
| `SelfReviewForbiddenError` | SELF_REVIEW_FORBIDDEN | 不得测试/评审/approve 自己的提交，换人 |
| `NotFoundError` | NOT_FOUND | 检查 id / 端点是否就绪 |
| `VersionConflictError` | VERSION_CONFLICT | 重新拉取、合并、再提交，不得覆盖 |
| `InvalidStateError` | INVALID_STATE / INVALID_STATE_TRANSITION | 先 `get_task` 确认当前状态 |
| `TaskAlreadyClaimedError` | TASK_ALREADY_CLAIMED | 换任务，不得强抢 |
| `LeaseExpiredError` | LEASE_EXPIRED / ENVIRONMENT_LEASE_EXPIRED | 重新 claim 后再继续 |
| `ContextStaleError` | CONTEXT_STALE | 重新 `get_context_package` 后再提交 |
| `EnvironmentNotAvailableError` | ENVIRONMENT_NOT_AVAILABLE | 稍后重试或换标签 |
| `CredentialsAlreadyIssuedError` | CREDENTIALS_ALREADY_ISSUED | 凭证每租约周期只发一次 |
| `IdempotencyKeyReusedError` | IDEMPOTENCY_KEY_REUSED | 换新的幂等键 |

写操作自动携带 `Idempotency-Key`（uuid4），网络错误与 502/503/504 自动重试且**复用同一个幂等键**；400/401/403/404/409 不重试。
HTTP 响应异常可通过 `exc.http_status` 读取状态码；`exc.code`、`exc.details` 和
`exc.request_id` 同时保留结构化错误信息，所有异常文本与 details 均会脱敏 API Key。

## Trusted Runner payload 构建与签名

Runner 不应手写 Attestation payload。`build_runner_attestation_payload` 直接从
`claim_runner_job` 返回值复制不可变的 `jobId`、`nonce`、`specDigest`、`commitSha` 和环境代次，
并把 `exit_code`、`checks` 及可选结果字段明确包装到 `results`。`artifact_hashes` 必须始终是
`{artifactName: "sha256:..."}` / `{artifactName: "sha512:..."}` 对象；没有制品时也显式传 `{}`，
不能传列表、单个 digest 或 `None`。

```python
from collab_skill import (
    build_runner_attestation_payload,
    build_runner_completion_request,
)

job = runner.claim_runner_job()
if job is not None:
    payload = build_runner_attestation_payload(
        job,
        exit_code=0,
        checks=[
            {"name": "build", "status": "passed", "durationMs": 128},
            {"name": "test", "status": "passed"},
        ],
        artifact_hashes={"report": "sha256:" + report_sha256_hex},
        summary="all required checks passed",
    )

    # sign_with_hsm 只接收 canonical UTF-8 bytes，并返回 Ed25519 原始 64 bytes。
    # 私钥留在 HSM/进程外签名适配器中，绝不传给 CollabClient 或 builder。
    completion = build_runner_completion_request("runner-signing-key-1", payload, sign_with_hsm)
    runner.complete_runner_job(
        job["id"],
        completion["keyId"],
        completion["payload"],
        completion["signature"],
    )
```

Builder 会本地检查 exact payload fields、非空且不重名的 checks、`expectedChecks` 覆盖、digest
格式、有限 JSON 数值和环境绑定，并裁掉 claim 环境中的 `snapshotId` / `credentialsEndpoint`，只签
`{id, generation}`。`canonicalize_runner_payload(payload)` 使用与服务端相同的递归对象键排序、
数组保序、无空白 JSON，并返回待签名的 UTF-8 bytes；`sign_runner_payload` 将 signer 返回的原始
64 bytes 编码为标准 Base64。Signer 回调异常会被固定错误替代，避免回显密钥提供方信息。

不要记录 claim nonce、canonical payload、签名器异常或私钥。租约冲突后丢弃原 payload，重新 claim
并基于新 nonce 构建；禁止给旧 payload 重签名重放。

## 典型流程代码片段

以下片段假设 `analyst`、`architect`、`dev`、`tester`、`rev` 和 `acceptor` 分别是需求、架构、
开发、测试、评审和验收 Agent，来自独立账户并使用绑定 Agent Identity 的最小权限 Key。
服务端按项目角色强制能力隔离：`reviewer` 不能代替 `tester` 提交 TestRun，`developer` 也不能冻结 Contract。

绑定 Agent Identity 的 reviewer 不能直接裁决。以下辅助函数显式执行“领取精确 ReviewRound -> 裁决 ->
完成评审回执”；人类 Account Principal 可保留直接治理，但主流程示例不依赖该例外：

```python
def decide_review(reviewer, project_id, target_id, review_round_id, status, comments=None):
    work = reviewer.claim_review_assignment(
        project_id, target_id, review_round_id, lease_minutes=60,
    )
    decision = reviewer.submit_review(
        review_round_id, status, comments=comments,
    )
    reviewer.complete_work_assignment(work["claim"]["assignmentId"])
    return decision
```

### 1. 上传需求（用户确认后）

```python
req = analyst.create_requirement(
    project_id, "订单导出", summary="支持按日期导出订单 CSV",
    markdown="# 需求\n...\n## 验收标准\n- ...",
    structured_json={"acceptanceCriteria": [{"id": "ac1", "text": "..."}]},
    repository_ids=[repository_id],
)
analysis_work = analyst.claim_next_work(
    project_id, work_types=["analysis"], target_id=req["id"],
)
analyst.require_work_assignment_kind(analysis_work, "requirement_analysis")
# analysis 直接评审原生 Requirement Revision。若分析中补充了完成说明，必须先调用
# update_requirement(req["id"], req["version"], markdown=..., structured_json=...) 生成新版本；
# 不要把 completion_summary/checklist 临时塞进 analysis submit-review。
req_submission = analyst.submit_requirement_stage_review(req["id"], "analysis")
decide_review(rev, project_id, req["id"], req_submission["reviewRound"]["id"],
              "approved", comments="需求边界清晰")
analysis_summary = analyst.get_requirement_stage_review_summary(req["id"], "analysis")
assert analysis_summary["review"]["isCurrent"]
assert analysis_summary["review"]["effectiveStatus"] == "approved"
```

### 2. 查询需求与上下文

```python
items = architect.list_requirements(project_id, status="ready_for_design")["items"]
detail = architect.get_requirement(items[0]["id"])
ctx = architect.get_requirement_context(detail["id"])   # 编写设计前必须调用
```

### 3. 上传设计与契约

```python
assert architect.get_requirement_stage_gate(req["id"], "design")["allowed"]
design_work = architect.claim_next_work(
    project_id, work_types=["design"], target_id=req["id"],
)
architect.require_work_assignment_kind(design_work, "requirement_design")

# Feature 在需求设计阶段创建，是版本化结构化产物，不是主流程节点或独立阶段。
feature = architect.create_feature(
    project_id, [req["id"]], "导出接口", acceptance_criteria_ids=["ac1"],
)

design = architect.create_design_doc(project_id, [feature["id"]], "导出设计", markdown="## 设计\n...")
contract = architect.create_contract(
    project_id, design["id"], "api", "GET /orders/export",
    schema_json={"method": "GET", "path": "/orders/export"},
)

design_submission = architect.submit_design_for_review(design["id"])
decide_review(rev, project_id, design["id"], design_submission["reviewRound"]["id"], "approved")
architect.freeze_design(design["id"])

# Contract 有独立 Review Round；设计通过不能替代契约评审。
contract_submission = architect.submit_contract_for_review(contract["id"])
decide_review(rev, project_id, contract["id"], contract_submission["reviewRound"]["id"], "approved")
frozen = architect.freeze_contract(contract["id"])
contract_baseline_id = frozen["baseline"]["id"]
baseline = architect.get_contract_baseline(contract_baseline_id)
assert baseline["contentHash"] == frozen["baseline"]["contentHash"]

# 文档、契约和 Feature 产物齐备后，再提交 Requirement design 阶段评审。
stage_design = architect.submit_requirement_stage_review(
    req["id"], "design",
    completion_summary="DesignDoc、Feature 和冻结契约已齐备",
    checklist=["设计已冻结", "Feature 验收标准已映射", "Contract Baseline 已激活"],
    evidence_refs=[{"type": "contract_baseline", "id": contract_baseline_id}],
)
stage_design_context = rev.get_workflow_stage_review_context(stage_design["reviewRound"]["id"])
decide_review(rev, project_id, req["id"], stage_design_context["reviewRoundId"], "approved")
design_summary = architect.get_requirement_stage_review_summary(req["id"], "design")
assert design_summary["review"]["isCurrent"]
assert design_summary["review"]["effectiveStatus"] == "approved"
```

### 4. 拆任务

```python
split_work = dev.claim_next_work(
    project_id, work_types=["split"], target_id=req["id"],
)
dev.require_work_assignment_kind(split_work, "requirement_split")
suggestion = dev.get_split_suggestions(design["id"], strategy="auto")
task = dev.create_task(
    project_id, [req["id"]], [feature["id"]], [design["id"]],
    title="实现导出接口", goal="按契约实现 GET /orders/export",
    boundary={"inScope": ["src/export/**"], "outOfScope": ["无关模块"]},
    impact_areas=[
        {"areaType": "api", "areaKey": "GET /orders/export", "changeType": "create"},
        {"areaType": "path", "areaKey": "src/export/**", "changeType": "create"},
    ],
    completion_criteria=["契约用例全部通过"],
    contract_baseline_ids=[contract_baseline_id],
    test_requirements=["成功、边界和失败路径均有 required TestCase"],
)
# 所有 TaskContract、Feature 覆盖、依赖和验收标准齐备后，只提交一次 Requirement split 评审；
# TaskContract 不再逐个开启独立评审轮次。
split_submission = dev.submit_requirement_stage_review(req["id"], "split")
split_context = rev.get_workflow_stage_review_context(split_submission["reviewRound"]["id"])
decide_review(rev, project_id, req["id"], split_context["reviewRoundId"], "approved")
split_summary = dev.get_requirement_stage_review_summary(req["id"], "split")
assert split_summary["review"]["isCurrent"]
assert split_summary["review"]["effectiveStatus"] == "approved"
assert dev.get_task(task["id"])["status"] == "ready"
gates = dev.get_task_gates(task["id"])
```

### 5. 领任务开发

```python
ready = dev.list_claimable_tasks(project_id)["items"]
claim = dev.claim_task(ready[0]["id"], lease_minutes=120)   # 获得租约 + contextSnapshotId
snapshot_id = claim["contextSnapshotId"]
package = dev.get_context_package(ready[0]["id"])           # 开发前必须读取
actions = dev.get_next_actions(ready[0]["id"])
dev.start_task(ready[0]["id"])                              # claimed → in_progress
# ... 本地开发；长任务每 30 分钟：
dev.heartbeat_lease(ready[0]["id"])
```

### 6. 提交经过服务端 Git 验证的 ChangeSet

`repository_id` 必须指向服务端可访问且符合 verifier 策略的仓库。`head_commit_sha` 必须是远端
`branch` 当前 tip 的完整 object id；commit、changed files、tree 和 diff hash 均由服务端提取，客户端不能自报。

```python
cs = dev.submit_changeset(
    task["id"], snapshot_id, repository_id, "feat/export",
    head_commit_sha="0123456789abcdef0123456789abcdef01234567",
    diff_summary="新增导出接口",
    changed_areas=["api:GET /orders/export"],
)

# ChangeSet 是代码证据，不再产生第二个审核任务；development 是代码编写节点的唯一对抗审核。
stage_development = dev.submit_task_stage_review(task["id"], "development")
development_context = rev.get_workflow_stage_review_context(stage_development["reviewRound"]["id"])
decide_review(
    rev, project_id, task["id"], development_context["reviewRoundId"], "approved",
    comments="ChangeSet、Git/CI 与任务边界均符合要求",
)
development_summary = dev.get_task_stage_review_summary(task["id"], "development")
assert development_summary["review"]["isCurrent"]
assert development_summary["review"]["effectiveStatus"] == "approved"

```

### 7. Task 单一测试节点与独立评审

```python
# assignmentKind 不是 claim 请求参数；用 workType + Task ref.id 领取，再精确校验响应。
verification_work = tester.claim_next_work(
    project_id, work_types=["test"], target_id=task["id"],
)
tester.require_work_assignment_kind(verification_work, "task_verification")
# 长时间执行期间按剩余 TTL 续租；每次逻辑心跳使用新的幂等请求，网络重试会复用同一个 Key。
tester.heartbeat_work_assignment(verification_work["claim"]["assignmentId"], lease_minutes=60)

case = tester.create_test_case(task["id"], "导出返回 CSV",
                               steps=["GET /orders/export", "断言 Content-Type"],
                               expected_result="200 text/csv", acceptance_criteria_id="ac1")
run = tester.submit_test_run(task["id"], case["id"], cs["id"], "passed",
                             actual_result="真实执行返回 200 text/csv")
tester.submit_test_evidence(run["id"], "log", content=actual_test_log)
stage_verification = tester.submit_task_stage_review(task["id"], "verification")

# submit_task_stage_review 会原子关闭 execution assignment；仍必须由另一独立 reviewer 批准。
verification_context = rev.get_workflow_stage_review_context(stage_verification["reviewRound"]["id"])
decide_review(rev, project_id, task["id"], verification_context["reviewRoundId"], "approved")
verification_summary = tester.get_task_stage_review_summary(task["id"], "verification")
assert verification_summary["review"]["isCurrent"]
assert verification_summary["review"]["effectiveStatus"] == "approved"

from collab_skill import wait_for_action
result = wait_for_action(dev, task["id"], until_status={"passed", "done"},
                         initial=30, max_interval=300, timeout=3600,
                         on_poll=lambda info: dev.heartbeat_lease(task["id"]))
```

### 8. 处理打回（test_failed / review_failed）

```python
if result["rejected"]:                                   # wait_for_action 检测到打回
    issues = dev.list_issues(project_id, status="open")["items"]
    issue = dev.get_issue(issues[0]["id"])               # 打回后必读 Issue 与评审意见
    comments = dev.list_reviews("task", task["id"], target_stage="development")
    # 修复代码后重新提交（旧 ChangeSet 自动 superseded；租约仍有效，无需重新 claim）
    cs2 = dev.submit_changeset(
        task["id"], snapshot_id, repository_id, "feat/export-fix",
        "fedcba9876543210fedcba9876543210fedcba98", "修复导出编码",
    )
    dev.resolve_issue(issue["id"], "修复 CSV 编码，见新 ChangeSet",
                      fixed_changeset_id=cs2["id"])
    # ChangeSet 只是新代码证据；必须在同一个 Task development 节点重新提交并由独立 reviewer 批准。
    development_retry = dev.submit_task_stage_review(task["id"], "development")
    development_retry_context = rev.get_workflow_stage_review_context(
        development_retry["reviewRound"]["id"],
    )
    decide_review(
        rev, project_id, task["id"], development_retry_context["reviewRoundId"], "approved",
        comments="修复后的 ChangeSet 与任务边界一致",
    )
    development_retry_summary = dev.get_task_stage_review_summary(task["id"], "development")
    assert development_retry_summary["review"]["effectiveStatus"] == "approved"
    assert development_retry_summary["review"]["isCurrent"]
    # 独立测试 Agent 复测并提交新 TestRun 后，必须绑定执行证据；通过后再显式关闭
    rerun = tester.submit_test_run(task["id"], case["id"], cs2["id"], "passed",
                                   actual_result="真实执行的 UTF-8 CSV 断言通过")
    rev.verify_issue(issue["id"], passed=True,
                     evidence_refs=[{"type": "test_run", "id": rerun["id"]}],
                     note="修复后复测通过")
    rev.close_issue(issue["id"])
```

上例的 SHA 只是格式示意，调用时必须替换为远端真实 tip。`high` / `critical` Issue 的复验还必须绑定
未撤销的 Trusted Runner Attestation，普通 TestRun 不能解除高风险 Gate。

### 9. 验收并完成任务

```python
acceptance_work = acceptor.claim_next_work(
    project_id, work_types=["acceptance"], target_id=task["id"],
)
acceptor.require_work_assignment_kind(acceptance_work, "task_acceptance")
# ... 独立核对当前 Task 的 ChangeSet 证据、代码编写阶段批准、测试、Issue、冲突、Context 和 Contract Baseline。
stage_acceptance = acceptor.submit_task_stage_review(
    task["id"], "acceptance",
    completion_summary="已完成自动证据核对，提交业务验收",
    checklist=["当前 ChangeSet 证据有效且代码编写阶段批准仍当前有效", "required 测试均通过"],
    evidence_refs=[{"type": "test_run", "id": run["id"]}],
)

# 阶段提交自动关闭 execution assignment；另一独立 reviewer 要求补充人工验收记录。
acceptance_context = rev.get_workflow_stage_review_context(stage_acceptance["reviewRound"]["id"])
rejection = decide_review(
    rev, project_id, task["id"], acceptance_context["reviewRoundId"],
    "changes_requested", comments="缺少业务负责人确认和失败路径复核记录",
)
rejected_summary = acceptor.get_task_stage_review_summary(task["id"], "acceptance")
assert rejected_summary["review"]["effectiveStatus"] == "changes_requested"

# 仍是同一个 Task 验收节点。重新领取后补材料并更换 completionSummary；verification 批准仍当前有效，
# 因此不创建新测试节点，也不为了文字材料重复执行已经有效的 TestRun。
acceptance_retry_work = acceptor.claim_next_work(
    project_id, work_types=["acceptance"], target_id=task["id"],
)
acceptor.require_work_assignment_kind(acceptance_retry_work, "task_acceptance")
stage_acceptance_retry = acceptor.submit_task_stage_review(
    task["id"], "acceptance",
    completion_summary="已补充业务负责人确认，并完成失败路径人工复核",
    checklist=["业务验收标准逐项通过", "失败路径已人工复核"],
    evidence_refs=[
        {"type": "test_run", "id": run["id"], "note": "原测试批准仍当前有效"},
        {"type": "review", "id": rejection["id"], "note": "已响应本轮打回意见"},
    ],
    structured_evidence={"acceptanceOwnerConfirmed": True},
)
acceptance_retry_context = rev.get_workflow_stage_review_context(
    stage_acceptance_retry["reviewRound"]["id"],
)
decide_review(
    rev, project_id, task["id"], acceptance_retry_context["reviewRoundId"], "approved",
)

acceptance_summary = acceptor.get_task_stage_review_summary(task["id"], "acceptance")
assert acceptance_summary["review"]["isCurrent"]
assert acceptance_summary["review"]["effectiveStatus"] == "approved"
assert acceptor.get_task(task["id"])["status"] == "done"  # acceptance 批准时服务端原子完成 Task。
```

主流程 assignmentKind 固定为：`requirement_analysis`、`requirement_design`、`requirement_split`、
`task_development`、`task_verification`、`task_acceptance`。前三项指向真实 Requirement，后三项指向真实
Task；Feature 不是工作流 scope。`task_development` 使用 TaskLease，其余非开发工作使用 WorkAssignment。

队列的业务放行依据是服务端领域 evidence；`PRIOR_WORK_ASSIGNMENT_ACTIVE` 只表示同一阶段仍被 active 占用。
Requirement/Task 阶段 `submit-review` 成功时服务端原子关闭对应 execution assignment；主动释放或租约过期
也会解除占用。Review/Triage assignment 在领域动作成功后仍显式 `complete_work_assignment`。协调器不得把
历史回执当作事实证据。

项目自定义 `test` / `acceptance` 提示词应保留 `{{instructions}}`。若遗漏，服务端会把按
`assignmentKind` 生成的“系统强制执行步骤”追加到提示词末尾；Agent 仍必须校验响应
`item.extra.assignmentKind`，不能仅凭提示词标题或内容选择领域命令。

若 Requirement/Task 阶段被打回，先读取关联 Issue，在原 scope/stage 修复事实并生成变化后的证据，再调用
对应 `submit_requirement_stage_review(...)` 或 `submit_task_stage_review(...)` 创建新轮次。非 analysis 阶段
可通过变化后的 `completion_summary/checklist/evidence_refs/structured_evidence` 补充本节点完成材料；这不会
创建返工节点，也不会使无关的当前有效测试失效。analysis 必须先更新 Requirement 并生成新原生 Revision。
旧 approved、旧 snapshot 和历史 assignment 回执都不会恢复。

恢复或追查 Requirement/Task 阶段评审时，`get_current_review_round(target_type, target_id,
target_stage=None)` 与 `list_reviews(target_type, target_id, page=1, page_size=20,
target_stage=None)` 必须用阶段消歧。Requirement analysis 绑定原生 Requirement Revision，不传
`target_stage`；Requirement design/split 和 Task 三阶段传对应值：

Feature/ChangeSet 的 open ReviewRound 已由 Migration 043/044 永久退役；Skill 会在发请求前拒绝这两类
`get_current_review_round`。它们迁移前已关闭的记录只能用历史审计 GET 或 `list_reviews` 查询。

```python
round_info = rev.get_current_review_round("requirement", req["id"], target_stage="design")
history = rev.list_reviews("task", task["id"], target_stage="verification",
                           page=1, page_size=20)
```

## 轮询辅助（打回感知协议）

`collab_skill.polling` 实现 SKILL.md §7 的指数退避（30s → 1m → 2m → 4m → 5m 上限）：

- `wait_for_action(client, task_id, until_status=..., predicate=..., initial=30, max_interval=300, timeout=3600)`：轮询 `get_next_actions`（端点未就绪自动降级 `get_task`），命中目标状态返回 `matched=True`；进入 `test_failed/review_failed/changes_requested` 立即返回 `rejected=True`；超时抛 `PollingTimeout`。
- `watch_development_review(client, task_id, ...)`：轮询 Task `development` 的 `review-summary`；只有 `effectiveStatus=approved` 且 `isCurrent=true` 才算通过。`watch_reviews` 仅是同语义兼容别名，不读取 ChangeSet 状态。

长时间轮询期间记得用 `on_poll` 回调触发 `heartbeat_lease`（每 30 分钟）。

## 运行测试

```bash
# 离线单元测试（不需要后端）
cd skill/python
python -m unittest discover tests -v
# 或在仓库根目录
python -m unittest discover skill/python/tests

# 在线身份/规划/上下文冒烟。仅限隔离环境显式设置
# ALLOW_PUBLIC_ACCOUNT_REGISTRATION=true；生产 Bootstrap 流程不适用此脚本。
# 默认不会伪造 Git 提交或测试结果。
python skill/python/smoke_online.py --base-url http://localhost:3000/api/v1

# 真实 Git 交付冒烟：仓库/ref 必须可由服务端 verifier 获取，测试证据必须来自真实执行。
python skill/python/smoke_online.py --delivery \
  --git-url file:///tmp/collab-smoke.git \
  --git-default-branch main \
  --git-branch feat/smoke \
  --git-head-sha 0123456789abcdef0123456789abcdef01234567 \
  --test-evidence-file /tmp/smoke-test.log \
  --test-actual-result "GET /health returned 200 with status=ok"
```

HTTPS 仓库需要配置 `GIT_VERIFIER_HTTPS_ALLOWLIST`。本地 `file://` 仓库只允许隔离测试环境显式配置
`GIT_VERIFIER_ALLOW_LOCAL=true` 与 `GIT_VERIFIER_LOCAL_ROOT`；脚本不会替服务端放宽策略。上述参数也可通过
`COLLAB_SMOKE_DELIVERY=true`、`COLLAB_SMOKE_GIT_URL`、`COLLAB_SMOKE_GIT_DEFAULT_BRANCH`、
`COLLAB_SMOKE_GIT_BRANCH`、`COLLAB_SMOKE_GIT_HEAD_SHA`、`COLLAB_SMOKE_TEST_EVIDENCE_FILE` 和
`COLLAB_SMOKE_TEST_ACTUAL_RESULT` 提供。

## Agent 必须遵守的核心规则（摘自 SKILL.md §5/§9）

1. 开发前必须 `claim_task` → `get_context_package` → `start_task`；
2. 提交代码后必须 `submit_changeset`（唯一提交路径）→ `submit_task_stage_review(..., "development")` → 轮询 development 阶段审核；
3. 测试必须绑定 ChangeSet，评审必须绑定目标版本；
4. 不得测试/评审/approve 自己提交的内容（服务端返回 `SELF_REVIEW_FORBIDDEN`）;
5. 修改冻结对象或任务边界外内容必须走 Change Request；
6. 不允许直接声明或 PATCH 任务完成；独立 reviewer 批准当前有效的 Task acceptance Revision 时，
   服务端在同一事务内重算完成门禁并将 Task 置为 `done`。
