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
    │   └── polling.py            # wait_for_action / watch_reviews 轮询辅助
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

还没有账户？用无鉴权的注册端点拿初始 Key（明文只返回这一次）：

```python
reg = CollabClient.create_account("http://localhost:3000/api/v1", "my-agent-account")
api_key = reg["apiKey"]["rawKey"]     # 立即保存；服务端只存哈希
```

安全约定：API Key 只出现在 `Authorization: Bearer` 头，客户端日志与异常消息一律脱敏为 `mac_***`。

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

## 典型流程代码片段

以下片段假设 `dev`（开发 Agent）与 `rev`（评审/测试 Agent，**另一个账户**）两个客户端已构造好。

### 1. 上传需求（用户确认后）

```python
req = dev.create_requirement(
    project_id, "订单导出", summary="支持按日期导出订单 CSV",
    markdown="# 需求\n...\n## 验收标准\n- ...",
    structured_json={"acceptanceCriteria": [{"id": "ac1", "text": "..."}]},
    repository_ids=[repository_id],
)
dev.submit_requirement_for_review(req["id"])   # 进入评审状态
```

### 2. 查询需求与上下文

```python
items = dev.list_requirements(project_id, status="ready_for_design")["items"]
detail = dev.get_requirement(items[0]["id"])
ctx = dev.get_requirement_context(detail["id"])   # 编写设计前必须调用（Phase 5 端点）
```

### 3. 上传设计与契约

```python
feature = dev.create_feature(project_id, [req["id"]], "导出接口")
design = dev.create_design_doc(project_id, [feature["id"]], "导出设计", markdown="## 设计\n...")
contract = dev.create_contract(project_id, design["id"], "api", "GET /orders/export",
                               schema_json={"method": "GET", "path": "/orders/export"})
dev.submit_design_for_review(design["id"])
```

### 4. 评审与批准（由另一账户执行，禁止自评）

```python
rev.approve_requirement(req["id"])                    # 需求批准 → ready_for_design
rev.approve_design(design["id"])                      # 设计批准，关联契约随之 approved
dev.freeze_contract(contract["id"])                   # 冻结契约后才能拆任务
rev.submit_review("design_doc", design["id"], design["version"],
                  "changes_requested", comments="缺少异常分支")   # 打回走 POST /reviews
```

### 5. 拆任务

```python
suggestion = dev.get_split_suggestions(design["id"], strategy="auto")  # Phase 5 端点
task = dev.create_task(
    project_id, [req["id"]], [feature["id"]], [design["id"]],
    title="实现导出接口", goal="按契约实现 GET /orders/export",
    boundary={"inScope": ["src/export/**"], "outOfScope": ["无关模块"]},
    impact_areas=[{"areaType": "api", "areaKey": "GET /orders/export", "changeType": "create"}],
    completion_criteria=["契约用例全部通过"],
    contract_links=[{"contractId": contract["id"]}],
)
dev.submit_task_for_review(task["id"])
rev.approve_task(task["id"])                          # 任务进入 ready
```

### 6. 领任务开发

```python
ready = dev.list_claimable_tasks(project_id)["items"]
claim = dev.claim_task(ready[0]["id"], lease_minutes=120)   # 获得租约 + contextSnapshotId
snapshot_id = claim["contextSnapshotId"]
package = dev.get_context_package(ready[0]["id"])           # 开发前必须读取（Phase 5 端点）
dev.start_task(ready[0]["id"])                              # claimed → in_progress
# ... 本地开发；长任务每 30 分钟：
dev.heartbeat_lease(ready[0]["id"])
```

### 7. 提交 ChangeSet 并等待结论

```python
cs = dev.submit_changeset(
    task["id"], snapshot_id, repository_id, "feat/export",
    commits=[{"sha": "abc123", "message": "feat: export api"}],
    diff_summary="新增导出接口",
    changed_files=["src/export/api.py"],
    changed_areas=["api:GET /orders/export"],
    ci_status="passed",
)

from collab_skill import wait_for_action, watch_reviews
result = wait_for_action(dev, task["id"], until_status={"passed", "done"},
                         initial=30, max_interval=300, timeout=3600,
                         on_poll=lambda info: dev.heartbeat_lease(task["id"]))
```

### 8. 他人测试与评审（第二账户）

```python
case = rev.create_test_case(task["id"], "导出返回 CSV",
                            steps=["GET /orders/export", "断言 Content-Type"],
                            expected_result="200 text/csv", acceptance_criteria_id="ac1")
run = rev.submit_test_run(task["id"], case["id"], cs["id"], "passed",
                          actual_result="200 text/csv")
rev.submit_test_evidence(run["id"], "log", content="curl 输出 ...")
rev.submit_review("changeset", cs["id"], 1, "approved", comments="LGTM")
```

### 9. 处理打回（test_failed / review_failed）

```python
if result["rejected"]:                                   # wait_for_action 检测到打回
    issues = dev.list_issues(project_id, status="open")["items"]
    issue = dev.get_issue(issues[0]["id"])               # 打回后必读 Issue 与评审意见
    comments = dev.list_reviews("changeset", cs["id"])
    # 修复代码后重新提交（旧 ChangeSet 自动 superseded；租约仍有效，无需重新 claim）
    cs2 = dev.submit_changeset(task["id"], snapshot_id, repository_id, "feat/export",
                               commits=["def456"], diff_summary="修复导出编码")
    dev.resolve_issue(issue["id"], "修复 CSV 编码，见新 ChangeSet")
    # 测试 Agent 复测后：rev.verify_issue(issue["id"], passed=True) → rev.close_issue(...)
```

### 10. 完成任务

```python
dev.complete_task(task["id"])    # 由服务端裁决；未满足条件抛 InvalidStateError，
                                 # details["missingConditions"] 列出缺口（如 required_tests_passed）
```

## 轮询辅助（打回感知协议）

`collab_skill.polling` 实现 SKILL.md §7 的指数退避（30s → 1m → 2m → 4m → 5m 上限）：

- `wait_for_action(client, task_id, until_status=..., predicate=..., initial=30, max_interval=300, timeout=3600)`：轮询 `get_next_actions`（端点未就绪自动降级 `get_task`），命中目标状态返回 `matched=True`；进入 `test_failed/review_failed/changes_requested` 立即返回 `rejected=True`；超时抛 `PollingTimeout`。
- `watch_reviews(client, task_id, ...)`：轮询任务活跃 ChangeSet 的 `reviewStatus` 直到 approved / changes_requested / rejected。

长时间轮询期间记得用 `on_poll` 回调触发 `heartbeat_lease`（每 30 分钟）。

## 运行测试

```bash
# 离线单元测试（不需要后端）
cd skill/python
python -m unittest discover tests -v
# 或在仓库根目录
python -m unittest discover skill/python/tests

# 在线冒烟（需要后端运行，Phase 1-4 端点）
python skill/python/smoke_online.py --base-url http://localhost:3000/api/v1
# Phase 5 端点就绪后：
python skill/python/smoke_online.py --extended
```

## Agent 必须遵守的核心规则（摘自 SKILL.md §5/§9）

1. 开发前必须 `claim_task` → `get_context_package` → `start_task`；
2. 提交代码后必须 `submit_changeset`（唯一提交路径），并按打回感知协议轮询；
3. 测试必须绑定 ChangeSet，评审必须绑定目标版本；
4. 不得测试/评审/approve 自己提交的内容（服务端返回 `SELF_REVIEW_FORBIDDEN`）;
5. 修改冻结对象或任务边界外内容必须走 Change Request；
6. 不允许直接声明任务完成，必须 `complete_task` 由服务端裁决。
