---
name: collab-dev-system
description: 多 Agent 协作开发平台的标准交互协议。当需要在多 Agent 协作开发平台上上传/查询需求、设计、任务，领取任务，提交 commit、测试结果或评审时使用本 skill。
---

# 多 Agent 协作系统 Skill

> 版本：v0.3

## 1. Skill 定位

本 Skill 是本地/线下 Agent 与协作系统交互的标准入口。Agent 必须通过 Skill 查询上下文、创建文档、领取任务、提交 ChangeSet、提交测试和评审结果。

Skill 不是简单 SDK，而是 Agent 的协作协议。

## 2. 附属文件引用链（按需加载）

本 Skill 只保留方法清单与核心协议，细节按需加载以下附属文件，不必一次性全部读入：

- 详细工作流见 `01_AGENT_WORKFLOW_PROTOCOL.md`；
- client 规范（签名、错误码、分页、重试）见 `02_AGENT_API_CLIENT_SPEC.md`；
- 上下文包结构见 `03_AGENT_CONTEXT_PACKAGE_SPEC.md`；
- 角色提示词见 `04_AGENT_ROLE_PROMPTS.md`；
- 护栏见 `05_AGENT_GUARDRAILS.md`。

## 3. 基本配置

配置文件示例见 `config.example.json`。

必须配置：

```json
{
  "baseUrl": "http://localhost:3000/api/v1",
  "apiKey": "YOUR_API_KEY",
  "agentName": "local-dev-agent",
  "agentRole": "developer",
  "agentVersion": "0.2.0"
}
```

`apiKey` 只允许通过 `Authorization: Bearer` 请求头发送，不得出现在 URL、请求体或日志中。

## 4. HTTP 调用形态（不带 SDK 的 Agent 直接调用）

所有方法都是普通 HTTP + JSON 调用，统一形态如下：

- 鉴权：每个请求带 `Authorization: Bearer <API_KEY>` 头；
- 写操作：POST/PATCH + JSON body，`Content-Type: application/json`；
- 创建/提交类操作建议附带 `Idempotency-Key` 头；
- 响应为统一 JSON 结构，列表接口支持 `page`/`pageSize` 参数并返回 `total`。

写操作示例（领取任务）：

```bash
curl -sS -X POST "$BASE_URL/tasks/task_001/claim" \
  -H "Authorization: Bearer $API_KEY" \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{"leaseMinutes": 120}'
```

读操作示例（拉取上下文包）：

```bash
curl -sS "$BASE_URL/agent/tasks/task_001/context-package" \
  -H "Authorization: Bearer $API_KEY"
```

下表中每个方法都可按上述形态直接换算为 curl 调用：方法对应的 HTTP 端点见"HTTP 端点"列，参数即 JSON body 字段（snake_case 参数对应 body 中的 camelCase 字段）。

## 5. 通用规则

Agent 必须遵守：

1. 接到需求后，先澄清，不要直接开发。
2. 用户确认需求后，调用 `create_requirement`。
3. 编写设计前，必须调用 `get_requirement_context`。
4. 拆任务前，必须读取已确认需求和已评审设计。
5. 任务必须包含边界、影响范围、依赖和完成标准。
6. 开发前必须调用 `claim_task`，开始开发时调用 `start_task`。
7. 开发前必须调用 `get_context_package`。
8. 不允许修改任务边界外内容，除非创建 Change Request。
9. 提交代码后必须调用 `submit_changeset`。
10. 测试必须绑定 ChangeSet。
11. 评审必须绑定目标版本。
12. 测试失败或评审不通过后，必须读取 Issue 并修复。
13. 不允许直接声明任务完成；必须调用 `complete_task` 并由服务端检查。
14. 需求完成必须由系统根据所有任务状态汇总。

## 6. Skill 方法映射表

### 6.1 项目和仓库

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `list_projects()` | `GET /projects` | 启动时确认可访问的项目 |
| `create_project(name, description)` | `POST /projects` | 初始化新项目 |
| `list_repositories(project_id)` | `GET /projects/{projectId}/repositories` | 提交 ChangeSet 前确认 repository_id |
| `create_repository(project_id, name, git_url, default_branch)` | `POST /projects/{projectId}/repositories` | 登记新代码仓库 |

### 6.2 需求

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `create_requirement(project_id, title, summary, markdown, structured_json, repository_ids)` | `POST /requirements` | 用户确认需求后上传 |
| `get_requirement(requirement_id)` | `GET /requirements/{id}` | 读取单个需求 |
| `list_requirements(project_id, status=None)` | `GET /requirements` | 查询项目需求列表 |
| `update_requirement(requirement_id, version, markdown, structured_json)` | `PATCH /requirements/{id}` | 带 version 更新需求 |
| `submit_requirement_for_review(requirement_id)` | `POST /requirements/{id}/submit-review` | 需求编写完成后进入评审状态 |
| `approve_requirement(requirement_id)` | `POST /requirements/{id}/approve` | 评审人（人类或被授权评审 Agent）批准需求 |
| `get_requirement_context(requirement_id)` | `GET /agent/requirements/{requirementId}/context` | 编写设计前拉取需求完整上下文 |

### 6.3 功能点

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `create_feature(project_id, requirement_ids, title, summary, markdown, structured_json)` | `POST /features` | 需求确认后拆分功能点 |
| `list_features(project_id, requirement_id=None)` | `GET /features` | 查询功能点列表 |
| `get_feature(feature_id)` | `GET /features/{id}` | 读取单个功能点 |
| `update_feature(feature_id, version, markdown, structured_json)` | `PATCH /features/{id}` | 带 version 更新功能点 |

### 6.4 设计和契约

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `create_design_doc(project_id, feature_ids, title, summary, markdown, structured_json)` | `POST /design-docs` | 设计完成后上传 |
| `list_design_docs(project_id, status=None)` | `GET /design-docs` | 查询设计文档列表 |
| `get_design_doc(design_doc_id)` | `GET /design-docs/{id}` | 读取单个设计文档 |
| `update_design_doc(design_doc_id, version, markdown, structured_json)` | `PATCH /design-docs/{id}` | 带 version 更新设计 |
| `submit_design_for_review(design_doc_id)` | `POST /design-docs/{id}/submit-review` | 设计完成后进入评审状态 |
| `approve_design(design_doc_id)` | `POST /design-docs/{id}/approve` | 评审人批准设计 |
| `create_contract(project_id, design_doc_id, contract_type, name, schema_json, markdown)` | `POST /contracts` | 设计中定义 API/Data/Page/Job 契约 |
| `list_contracts(project_id, status=None)` | `GET /contracts` | 查询契约列表 |
| `get_contract(contract_id)` | `GET /contracts/{id}` | 读取单个契约 |
| `freeze_contract(contract_id)` | `POST /contracts/{id}/freeze` | 设计评审通过后冻结契约 |

### 6.5 任务

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `create_task(project_id, requirement_ids, feature_ids, design_doc_ids, title, goal, boundary, impact_areas, completion_criteria)` | `POST /tasks` | 基于冻结契约拆分任务 |
| `get_split_suggestions(design_doc_id, strategy="auto")` | `POST /design-docs/{designId}/suggest-split` | 拆任务前请求任务拆分建议（策略与响应见 `02_architecture/09_TASK_SPLITTING_DESIGN.md`） |
| `submit_task_for_review(task_id)` | `POST /tasks/{id}/submit-review` | 任务定义完成后进入评审状态 |
| `approve_task(task_id)` | `POST /tasks/{id}/approve` | 评审人批准任务，任务进入 ready |
| `add_task_dependency(task_id, depends_on_task_id)` | `POST /tasks/{id}/dependencies` | 声明任务依赖 |
| `list_claimable_tasks(project_id)` | `GET /tasks?status=ready` | 开发 Agent 找可领取任务 |
| `claim_task(task_id, lease_minutes=120)` | `POST /tasks/{id}/claim` | 领取任务并获得租约 |
| `start_task(task_id)` | `POST /tasks/{id}/start` | 开始开发（claimed → in_progress） |
| `heartbeat_lease(task_id)` | `POST /tasks/{id}/lease/heartbeat` | 长任务每 30 分钟续租，防止租约过期 |
| `release_task(task_id, reason=None)` | `POST /tasks/{id}/release` | 主动放弃任务，任务回 ready |
| `reopen_task(task_id, reason)` | `POST /tasks/{id}/reopen` | 重开已完成任务（done → ready，需重新 claim） |
| `get_task(task_id)` | `GET /tasks/{id}` | 读取任务当前状态和版本 |
| `complete_task(task_id)` | `POST /tasks/{id}/complete` | 所有检查通过后请求服务端判定完成 |
| `get_context_package(task_id)` | `GET /agent/tasks/{taskId}/context-package` | 开发/测试/评审前拉取任务上下文包 |
| `get_next_actions(project_id=None, task_id=None)` | `GET /agent/tasks/next-actions` | 不确定下一步时、以及提交后按打回感知协议轮询 |

### 6.6 开发提交

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `submit_changeset(task_id, context_snapshot_id, repository_id, branch, commits, diff_summary, changed_files, changed_areas, pull_request=None, ci_status=None)` | `POST /tasks/{taskId}/changesets` | 代码提交后登记 ChangeSet（唯一的 changeset 提交路径） |
| `list_changesets(task_id)` | `GET /tasks/{id}/changesets` | 查询任务的历史 ChangeSet |

### 6.7 测试

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `create_test_case(task_id, title, steps, expected_result, acceptance_criteria_id=None)` | `POST /tasks/{id}/test-cases` | 根据验收标准创建测试用例 |
| `submit_test_run(task_id, test_case_id, changeset_id, status, actual_result, failure_reason=None, reproduce_command=None, logs=None)` | `POST /tasks/{id}/test-runs` | 执行测试后提交结果，必须绑定 ChangeSet |
| `list_test_runs(task_id)` | `GET /tasks/{id}/test-runs` | 查询任务的测试执行记录 |
| `submit_test_evidence(test_run_id, evidence_type, content)` | `POST /test-runs/{id}/evidences` | 为 TestRun 附加日志、截图等证据 |
| `claim_test_environment(task_id, test_case_id, lease_duration=3600, required_snapshot=None, tags=None)` | `POST /test-environments/claim` | 执行测试前租用隔离测试环境（身份由鉴权头识别） |
| `get_environment_credentials(environment_id)` | `GET /test-environments/{id}/credentials` | 租用后一次性获取数据库凭证（每租约周期仅可成功一次，再次调用返回 409 CREDENTIALS_ALREADY_ISSUED） |
| `apply_snapshot(environment_id, snapshot_id, clean_before_apply=True, validate_after_apply=True)` | `POST /test-environments/{envId}/apply-snapshot` | 测试前在环境上应用测试数据快照 |
| `release_test_environment(environment_id, cleanup_data=True, test_result=None)` | `POST /test-environments/{envId}/release` | 测试完成后释放环境（环境相关端点见 `02_architecture/10_TEST_DATA_ENVIRONMENT_DESIGN.md`） |

### 6.8 评审和 Issue

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `submit_review(target_type, target_id, target_version, status, comments, comments_json=None)` | `POST /reviews` | 对需求/设计/任务/ChangeSet/TestRun 提交评审结论 |
| `create_issue(project_id, task_id, title, description, severity, source)` | `POST /issues` | 测试/评审发现问题时登记 Issue |
| `list_issues(project_id, status=None)` | `GET /issues` | 查询 Issue 列表 |
| `get_issue(issue_id)` | `GET /issues/{id}` | 读取 Issue 详情（打回后必读） |
| `get_open_issues()` | `GET /agent/issues/open` | 拉取当前 Agent 相关的未解决 Issue |
| `resolve_issue(issue_id, resolution)` | `POST /issues/{id}/resolve` | 修复完成后说明修复方式 |
| `verify_issue(issue_id, passed, note)` | `POST /issues/{id}/verify` | 测试 Agent 验证修复；passed=false 时服务端置回 open |
| `close_issue(issue_id)` | `POST /issues/{id}/close` | 验证通过后关闭 Issue |

### 6.9 变更

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `create_change_request(project_id, title, description, reason, affected_targets)` | `POST /change-requests` | 需要修改冻结对象或任务边界外内容时 |
| `list_change_requests(project_id, status=None)` | `GET /change-requests` | 查询变更请求列表 |
| `get_change_request(change_request_id)` | `GET /change-requests/{id}` | 读取变更请求详情 |
| `analyze_change_request(change_request_id)` | `POST /change-requests/{id}/analyze` | 协调 Agent 分析影响范围 |
| `accept_change_request(change_request_id)` | `POST /change-requests/{id}/accept` | 接受变更，相关文档进入 change_pending |
| `reject_change_request(change_request_id)` | `POST /change-requests/{id}/reject` | 拒绝变更 |
| `implement_change_request(change_request_id)` | `POST /change-requests/{id}/implement` | 变更进入实施 |
| `close_change_request(change_request_id)` | `POST /change-requests/{id}/close` | 变更实施完成后关闭 |

### 6.10 协调和观测

| 方法名 | HTTP 端点 | 何时调用 |
| --- | --- | --- |
| `get_conflicts(project_id)` | `GET /graph/projects/{id}/conflicts` | 协调 Agent 检查任务间冲突 |
| `get_timeline(project_id=None, actor_account_id=None, actor_api_key_id=None, from_time=None, to_time=None)` | `GET /timeline` | 追溯项目/某个执行者的操作历史（支持分页） |

## 7. 打回感知协议

Agent 提交 ChangeSet 或调用任一 `submit_*_for_review` 后，不得假定会通过，必须按以下节奏轮询感知打回：

1. 提交后调用 `get_next_actions` 开始轮询；
2. 轮询间隔：建议初始 30 秒，指数退避（30s → 1m → 2m → 4m），上限 5 分钟；
3. 发现 `test_failed` / `review_failed` / `changes_requested` 时：
   - 先调用 `get_issue` / `get_open_issues` 读取关联 Issue；
   - 再读取评审意见（Review 的 comments）；
   - 然后进入修复流程（完整序列见 `01_AGENT_WORKFLOW_PROTOCOL.md` §2.8）；
4. 打回后租约仍然有效（任务回到 in_progress），无需重新 claim；
5. 长时间轮询期间，仍须按租约协议每 30 分钟调用 `heartbeat_lease`。

## 8. Agent 工作模式

### 8.1 需求分析 Agent

输入：用户原始需求。  
输出：Requirement。

步骤：

1. 澄清目标、范围、非目标和验收标准；
2. 整理 Markdown；
3. 生成 structured_json；
4. 调用 create_requirement；
5. 提交评审或等待用户确认（approve 由评审人调用 approve_requirement）。

### 8.2 设计 Agent

输入：Requirement + Feature。  
输出：DesignDoc + Contract。

步骤：

1. 获取需求上下文（get_requirement_context）；
2. 拆功能点；
3. 编写设计；
4. 定义 API/Data/Page/Job Contract；
5. 提交设计评审；
6. 评审人 approve_design 后冻结 Contract。

### 8.3 开发 Agent

输入：Task。  
输出：ChangeSet。

步骤：

1. list_claimable_tasks；
2. claim_task(task_id, lease_minutes=120)；
3. get_context_package；
4. start_task；
5. 本地开发（长任务每 30 分钟 heartbeat_lease）；
6. 提交代码；
7. submit_changeset；
8. 按打回感知协议轮询 get_next_actions，进入测试/评审等待或修复流程。

### 8.4 测试 Agent

输入：Task + ChangeSet。  
输出：TestCase + TestRun。

步骤：

1. get_context_package；
2. 按 repositories[].gitUrl + changeset.branch + commits[].sha 拉取被测代码；
3. 根据验收标准生成测试；
4. 执行测试；
5. submit_test_run；
6. 失败时提交复现信息（可用 submit_test_evidence 附证据）；
7. 修复后重测，用 verify_issue(passed, note) 给出验证结论。

### 8.5 评审 Agent

输入：Design/Task/ChangeSet/TestRun。  
输出：Review。

步骤：

1. 读取目标对象和版本；
2. 检查契约、边界和证据（评审 ChangeSet 时须拉取指定 commit 的代码）；
3. submit_review；
4. 不通过时说明原因和修改建议；
5. 被授权的评审 Agent 可对需求/设计/任务调用对应 approve 端点（approve 是独立于 submit_review 的动作）。

## 9. 禁止行为

Agent 禁止：

- 跳过需求确认直接开发；
- 不读取 Context Package 就开发；
- 修改任务边界外内容但不上报；
- 直接把任务状态改为 done；
- 测试失败后不提交复现信息；
- 对已冻结 Contract 直接修改；
- 覆盖他人版本；
- 忽略 high/critical Issue；
- 测试、评审或 approve 自己提交的 ChangeSet/文档（服务端返回 SELF_REVIEW_FORBIDDEN）；
- 在系统外私自决定任务完成。

## 10. 推荐本地实现

Skill 可以实现为：

- Python 包；
- Node.js SDK；
- CLI 工具；
- MCP server；
- 本地 Agent 插件。

最小能力：

```text
client.request(method, path, body)
client.create_requirement(...)
client.get_context_package(...)
client.submit_changeset(...)
client.submit_test_run(...)
client.submit_review(...)
```
