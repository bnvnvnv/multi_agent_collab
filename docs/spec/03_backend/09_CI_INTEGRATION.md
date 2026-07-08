# 09_CI_INTEGRATION — CI 集成设计（把"声明可信"升级为"机器可证"）

版本：v1.0
日期：2026-07-08
背景：R2 对抗审核 P1——状态机预留的 `ci_start/ci_passed/ci_failed` 无任何触发端点，
"测试通过"的原始依据是执行者自报声明，系统本身不运行任何验证。本设计补上这个环。

## 1. 设计目标与信任模型

**目标**：为交付链引入一个**独立于提交者的机器验证环节**——CI 结果由专职 CI Runner
身份回调写入，而不是由提交变更集的 Agent 自报。

**信任模型的增量**（在既有"身份隔离 + 版本锚定 + 证据留痕 + 结构门槛"之上）：

| 既有机制 | CI 集成后的增强 |
|---|---|
| TestRun = 非本人的结果声明 | CiRun = 独立 Runner 身份对特定 ChangeSet 的机器执行结果 |
| 证据 = logs/复现命令（可编造） | 证据 += runUrl（外部系统可核对）+ reportHash（产物防篡改锚点） |
| 完成裁决五条件 | += `ci_passed`（项目开启 CI 时） |

系统仍不亲自运行测试（Runner 是外部进程），但"通过"从"某人说通过"升级为
"**一个不能是提交者的专职身份，对这个 changeset 报告了带外部可核对证据的执行结果**"。
合谋伪造仍然存在理论空间，但成本从"一行 JSON"上升到"控制独立的 CI 身份并伪造 runUrl/报告哈希"。

## 2. 角色与交互流程

**角色**：提交 Agent（开发者）、**CI Runner**（独立身份：单独的 API Key / Agent Identity，
通常是一个跑在仓库侧的常驻进程，拉代码→跑构建与测试→回报）、人类协调者。

### 2.1 开启 CI 的项目（ci_required = true）

```text
提交 Agent                    系统                          CI Runner
    │ POST /tasks/{id}/changesets │                              │
    │────────────────────────────>│ task → ci_running            │
    │   响应 taskStatus=ci_running │ cs.ci_status = pending       │
    │   next-actions: wait_ci     │                              │
    │                             │<──── GET /ci/pending ────────│（轮询发现待验证任务）
    │                             │  [{changesetId, branch,      │
    │                             │    repositoryId, taskId…}]   │
    │                             │<─ POST …/ci-runs {running} ──│（可选：宣告开跑）
    │                             │      拉代码、构建、跑测试 …    │
    │                             │<─ POST …/ci-runs {passed,    │
    │                             │     runUrl, reportHash,      │
    │                             │     checks[], summary}       │
    │                             │ task → code_reviewing        │
    │      （之后走既有评审/测试/complete 链路，完成裁决多一条 ci_passed）
```

**失败分支**（07_STATE_TRANSITION_RULES §14.5 落地）：

```text
POST …/ci-runs {failed, logs, summary}
  → task: ci_running → in_progress（ci_failed 命令，租约持有者原地返工）
  → 自动创建 Issue（sourceType=ci_run，severity 默认 high，挂链 task + changeset）
  → cs.ci_status = failed；timeline: changeset.ci_failed
提交 Agent 修复后重新提交 ChangeSet → 旧集 superseded → 新集重新进入 ci_running
```

### 2.2 未开启 CI 的项目（默认）

行为与现状完全一致：提交后直接推导 code_reviewing，完成裁决不含 ci_passed。
**CI 是项目级 opt-in**（`POST /projects/{id}/ci-config`，admin 权限），存量项目零影响。

### 2.3 人类视角

- 变更集抽屉已展示 `CI：<status>`；开启 CI 后该值为受控枚举（pending/running/passed/failed）；
- complete 失败的 missingConditions 新增 `ci_passed`（前端翻译"CI 未通过"）；
- CI 失败的 Issue 与其他 Issue 一样出现在任务抽屉"关联问题"区，logs/runUrl 可追溯。

## 3. API

| 端点 | 权限 | 说明 |
|---|---|---|
| `POST /projects/{id}/ci-config` `{ciRequired}` | 项目 admin | 开关项目 CI 门 |
| `GET /ci/pending?projectId=` | 项目 read | Runner 的工作队列：ci_running 任务的活跃 ChangeSet（含 branch/repositoryId） |
| `POST /changesets/{id}/ci-runs` | scope `ci_run:create` + 项目 write | 回报结果 `{status: running\|passed\|failed, runUrl?, reportHash?, summary?, logs?, checks?[]}`，支持 Idempotency-Key |

**安全约束**：回报者三元组（账户/Key/Agent）不得与 ChangeSet 提交者相同
（`SELF_REVIEW_FORBIDDEN`，与测试/评审同一护栏）——提交者不能给自己发绿灯。

## 4. 状态联动（真源不变，补触发）

- 推导（delivery-status）增加 **CI 门**：项目开启 CI 且活跃 ChangeSet 最新 CiRun 非 passed
  → 推导停在 `ci_running`（优先于评审/测试推导；评审先到也不能越过 CI）；
- `failed` 的回退是**显式命令**而非推导：ci-runs 端点内执行 `ci_failed`（→ in_progress）+ 建 Issue
  （推导只在交付态集合内运动，in_progress 不属于推导范围——与租约/返工语义一致）；
- `passed` 后由推导自然前进（code_reviewing / testing / passed）；
- 完成裁决新增条件：开启 CI 时活跃 ChangeSet 的最新 CiRun 必须 passed。

## 5. 数据

`ci_runs`：id / project_id / changeset_id / task_id / status(running|passed|failed) /
run_url / report_hash / summary / logs / checks(JSONB) / reported_by_* 三元组 / created_at。
同一 ChangeSet 可多行（running→终态、重跑），**最新一行为准**。
`projects.ci_required BOOLEAN DEFAULT false`。

## 6. 执行绑定：如何确保"跑的就是这个变更集的代码"

三层绑定，逐层回答"结果凭什么算数"：

1. **代码绑定（强，已实现）**：`/ci/pending` 返回 ChangeSet 声明的 `commitShas`，Runner
   **必须按 sha checkout**（禁止按分支最新——分支可能已前进）；回报时必填 `commitSha`，
   服务端校验其属于该 ChangeSet 的 commit 集合，不匹配 409 `CI_COMMIT_MISMATCH`。
   git sha 是内容寻址的：按 sha checkout 到的代码内容在数学上不可伪造，
   这把"执行的代码 = 变更集声明的代码"钉死。
2. **执行存证（中，已实现存证、未实现核验）**：runUrl（外部系统可核对）、
   reportHash（报告防篡改锚点）、checks 明细落库；自动核验（拉取报告重算哈希、
   Runner HMAC 签名）留待后续。
3. **任务对应（分层设计）**：CI 验证的是**仓库级**回归（构建 + 全量测试套件），
   任务级 required 验收用例仍由 TestRun 承载——两道门叠加，CI passed 不豁免必测用例；
   "CI checks 自动映射 testCase 并落 TestRun"留待后续。

## 7. 降级与边界

- Runner 宕机：任务停在 ci_running（可观测：画布黄色 + next-actions wait_ci），人类可在
  ci-config 关闭 CI 门放行（关闭后推导立即越过 CI 门），恢复后再开启；
- 结果晚到（ChangeSet 已 superseded）：只落 CiRun 记录与时间线，不改任务状态、不建 Issue；
- reportHash 本期仅存证（防篡改锚点），自动核验（拉取报告重算哈希）留待后续；
- Runner 的身份建议：专用账户 + 专用 Key（scope 至少 `ci_run:create` + 项目 write 角色），
  不复用任何开发 Agent 的 Key。

## 8. 与 Jenkins 等外部 CI 集成（不自研执行器）

本设计是**回调协议**，执行器天生外置。两种接法：

**拉取式（零平台改动）**：Jenkins Pipeline 定时/常驻 stage 用 skill 轮询——
`get_pending_ci_jobs(projectId)` → 按 `commitShas` checkout 构建测试 →
`report_ci_result(changesetId, status, commit_sha, run_url=BUILD_URL, ...)`。

**推送式（Webhook，Phase 13）**：`POST /projects/{id}/webhooks` 注册
`{url: <Jenkins Generic Webhook Trigger 地址>, secret, eventPrefixes: ["changeset."]}`；
平台 outbox 事件经 HMAC-SHA256 签名（X-Collab-Signature）推给 Jenkins，
参数化构建取 payload 里的 changesetId/commit，构建完仍回调 ci-runs。
同一 Webhook 机制也用于通知桥（eventPrefixes 如 ["review.", "issue."] 推 IM）。
投递语义：at-most-once、5s 超时、失败仅日志——关键流转不依赖 Webhook 送达
（Jenkins 侧建议保留低频轮询兜底）。
