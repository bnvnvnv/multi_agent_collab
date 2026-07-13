# Context Package 规范

> 版本：v0.3

## 1. 用途

Context Package 是 Agent 执行任务前必须读取的完整上下文。它也是判断 Agent 是否基于过期信息开发的依据。

获取端点：`GET /agent/tasks/{taskId}/context-package`。字段名以后端 v0.3 返回为准。

## 2. 顶层结构

```json
{
  "contextSnapshotId": "ctx_001",
  "task": {},
  "requirements": [],
  "features": [],
  "designDocs": [],
  "contracts": [],
  "repositories": [],
  "dependencies": [],
  "blockedBy": [],
  "relatedTasks": [],
  "impactAreas": [],
  "changesets": [],
  "testCases": [],
  "testRuns": [],
  "runnerAttestations": [],
  "reviews": [],
  "issues": [],
  "changeRequests": [],
  "decisions": [],
  "timeline": [],
  "constraints": {},
  "nextActionHints": []
}
```

## 3. 关键字段说明

- `repositories`：任务涉及的代码仓库列表，每项含 `gitUrl`、`defaultBranch` 等。测试/评审 Agent 必须用 `repositories[].gitUrl` + `changeset.branch` + `commits[].sha` 拉取被测/被审代码；
- `dependencies`：本任务声明的依赖任务及其状态；
- `blockedBy`：当前实际阻塞本任务的任务/对象列表，非空时不应开始开发；
- `relatedTasks`：同需求/同影响范围的相关任务，用于避免重复实现和冲突；
- `changesets`：本任务的历史 ChangeSet（含被 superseded 的旧提交）；
- `testRuns`：直接包含执行 commit、`attestationId` 与 `trustStatus`，不可把客户端自报日志当作可信机器证据；
- `runnerAttestations`：当前任务的 Runner/签名 fingerprint/Job/commit/CI Run/TestRun 绑定及撤销状态；不含签名、公钥或私钥；
- `contracts[].baseline`：任务显式绑定的不可变 Contract Baseline，含 `id/revisionId/revisionNumber/contentHash/status`；同设计下的背景 Contract 可能没有 baseline，不能作为实现依据；
- `changeRequests`：与本任务关联的变更请求及其状态（关注 change_pending 的文档）；
- `decisions`：与本任务相关的历史决策记录，开发前必须遵守；
- `timeline`：本任务的关键事件时间线，用于快速了解来龙去脉。

## 4. 必须包含的版本信息（constraints.contextVersions）

版本信息位于 `constraints.contextVersions`（v0.2 起不再使用顶层 `versions` 字段）：

```json
{
  "constraints": {
    "contextVersions": [
      {
        "entityType": "requirement",
        "entityId": "req_001",
        "version": 3
      },
      {
        "entityType": "design_doc",
        "entityId": "design_001",
        "version": 4
      },
      {
        "entityType": "contract",
        "entityId": "contract_001",
        "version": 2,
        "baselineId": "baseline_001",
        "contentHash": "sha256:..."
      },
      {
        "entityType": "task",
        "entityId": "task_001",
        "version": 1
      }
    ]
  }
}
```

## 5. constraints

```json
{
  "allowedImpactAreas": [
    "api:POST:/api/orders/{orderId}/pay",
    "class:OrderPayController",
    "table:order_payment"
  ],
  "forbiddenChanges": [
    "不要修改支付页 UI",
    "不要修改退款流程"
  ],
  "mustPassChecks": [
    "required_tests_passed",
    "code_review_approved",
    "no_high_issues"
  ],
  "contextVersions": [],
  "requiredTestCaseIds": [],
  "knownRisks": [],
  "openQuestions": []
}
```

兼容检查名 `code_review_approved` 指 Task development ReviewRound 当前有效批准；ChangeSet 自身不创建
ReviewRound，`changeset.reviewStatus=approved` 只是 development 结论的投影。

字段说明：

- `mustPassChecks`：提交/批准 Task acceptance 前必须全部满足的检查项（v0.2 起替代旧字段名 `requiredChecks`）；
- `contextVersions`：见第 4 节；Contract 项还必须核对 `baselineId` 与 `contentHash`；
- `requiredTestCaseIds` / `knownRisks` / `openQuestions`：扩展字段，服务端 v0.2 起返回。

## 6. Agent 使用方式

开发 Agent 应这样使用：

1. 读取 task.goal；
2. 读取 task.boundary；
3. 读取 contracts，并确认任务所需项都带 active baseline；
4. 读取 constraints.allowedImpactAreas；
5. 读取 dependencies 和 blockedBy（blockedBy 非空则不要开工）；
6. 读取 open issues 和 decisions；
7. 开发；
8. submit_changeset 时带 contextSnapshotId。

测试 Agent 应这样使用：

1. 读取 requirements.acceptanceCriteria；
2. 读取 task.completionCriteria；
3. 读取 contracts；
4. 读取 changesets，按 repositories[].gitUrl + changeset.branch + commits[].sha 检出代码；
5. 生成或执行测试用例（优先覆盖 constraints.requiredTestCaseIds）；
6. submit_test_run。

评审 Agent 应这样使用：

1. 读取目标 open Review Round 的 revisionId/revisionNumber；
2. 对照 requirement/design/task/contract 与 Contract Baseline hash；
3. 评审 Task development 时，检查其 Revision 固化的 ChangeSet 是否满足任务契约，并检出指定 commit；
4. 核对 `runnerAttestations[].trustStatus`、subject commit 和对应 CI Run/TestRun；
5. 提交 review。

## 7. 过期判断

如果当前版本与 snapshot 的 constraints.contextVersions 不一致：

```text
requirement version changed
design version changed
contract baseline id/revision/content hash changed or baseline superseded
task version changed
dependency status changed
```

则 snapshot 标记 stale。收到 CONTEXT_STALE 后必须重新 get_context_package 并确认，不得基于过期上下文提交。

## 8. 最小上下文要求

任何任务的 Context Package 至少包含：

- task；
- related requirements；
- related features；
- related design docs；
- related contracts；任务绑定项必须带 active Baseline；
- repositories；
- dependencies 和 blockedBy；
- impact areas；
- constraints（含 mustPassChecks 和 contextVersions）；
- 当前任务的 `runnerAttestations` 数组（允许为空，但字段不能缺失）。

缺少这些字段时，Agent 不应开发。
