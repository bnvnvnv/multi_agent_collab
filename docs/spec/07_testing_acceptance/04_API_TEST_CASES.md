# API 测试用例

版本：v0.4

## 1. Auth

### API-AUTH-001 无 Key 请求

请求：

```http
GET /api/v1/projects
```

期望：401 UNAUTHORIZED。

### API-AUTH-002 Scope 不足

使用只有 `requirement:read` 的 Key 调用创建任务。

期望：403 FORBIDDEN。

## 2. Requirement

### API-REQ-001 创建需求

请求：

```http
POST /api/v1/requirements
```

期望：

- success=true；
- 返回 id；
- version=1；
- timeline 有 requirement.created。

### API-REQ-002 版本冲突

用旧 version PATCH。

期望：409 VERSION_CONFLICT。

## 3. Contract

### API-CONTRACT-001 冻结 Contract

调用：

```http
POST /api/v1/contracts/{id}/freeze
```

期望：

- status=frozen；
- timeline 有 contract.frozen。

### API-CONTRACT-002 修改冻结 Contract

PATCH frozen Contract。

期望：422 CONTRACT_FROZEN。

## 4. Task

### API-TASK-001 创建任务缺少 impactAreas

期望：400 VALIDATION_ERROR 或 422 TASK_NOT_READY。

### API-TASK-002 领取 ready 任务

期望：

- 任务状态 claimed；
- lease 创建；
- contextSnapshot 创建。

### API-TASK-003 任务完成失败

缺少测试和评审时调用 complete。

期望：422 COMPLETION_CHECK_FAILED。

### API-TASK-004 领取已被领取任务

Agent A 已 claim 任务后，Agent B 再次 claim 同一任务。

期望：

- 409 TASK_ALREADY_CLAIMED；
- 任务仍归 Agent A，租约不变。

### API-TASK-005 租约过期后重新领取

Agent A 领取任务后停止 heartbeat，等待租约过期，Agent B 再 claim。

期望：

- 租约到期后任务回 ready，timeline 有 task.lease_expired；
- Agent B claim 成功；
- 生成新 lease 和新 contextSnapshot。

## 5. ChangeSet

### API-CS-001 提交 ChangeSet

期望：

- ChangeSet 创建；
- commit 记录创建；
- 响应不含 `reviewRound`，不产生 target=changeset ReviewRound 或 review 工作项；
- `reviewStatus` 初始为 `pending`，但不存在 ChangeSet ReviewRound；代码审核通过 Task development
  `submit-review` 创建唯一多轮 ReviewRound；
- 任务状态 changeset_submitted；
- timeline 有 changeset.submitted。

### API-CS-002 旧 Context 提交

期望：CONTEXT_SNAPSHOT_STALE 或 changeset stale。

## 6. Test

### API-TEST-001 failed TestRun

期望：

- TestRun 创建；
- Issue 创建；
- 任务状态 test_failed；
- 画布节点 red。

### API-TEST-002 passed TestRun

期望：

- TestRun 创建；
- required test passed；
- 不生成 Issue。

## 7. Review

### API-REV-001 approved Review

期望：

- Review 创建；
- target review status updated；
- timeline 有 review.approved。

### API-REV-002 changes_requested Review

期望：

- Review 创建；
- Issue 创建；
- target 状态变 changes_requested 或 review_failed。

## 8. Canvas

### API-CANVAS-001 获取单需求画布

期望：

- 返回 nodes；
- 返回 edges；
- split 当前批准后派生 N 个 Task 时，完整投影节点数为 `3 + 3N`、`workflow_next` 为 `2 + 3N`；
- 包含 requirement_analysis_phase、requirement_design_phase、task_split_phase、真实 task、
  verification_phase、acceptance_phase，不包含 Feature 主节点；
- 前序批准前不存在下一节点；批准后首次派生；随后上游 stale 时保留原节点并 blocked/context_stale；
- 四态审核与 active execution 正交，下游不回染上游；
- 规划节点 detailTarget 指向 Requirement，交付分支 detailTarget 指向真实 Task；
- `stage:*` Issue 只进入原 Requirement/Task 阶段；TestRun/Review/CI Issue
  按来源精确分流，已有多个 Task 时也不重复或串阶段；
- 单个 Task 增加多个 TestCase/TestRun 不增加主节点；当前非 superseded ChangeSet、active required TestCase 和当前 ChangeSet 最新 TestRun与 Evidence Gate
  使用同一口径，历史/optional/inactive 事实不得改变当前阶段状态或计数。

### API-CANVAS-002 自动布局与位置锁

期望：

- 新 Task 分支首次派生后未锁定分支自动对齐，未锁定 Requirement 公共链垂直居中；
- 节点 PATCH 含 x/y 后，后续投影刷新保留坐标；
- 批量保存布局后，所有提交节点在投影刷新后保留坐标；
- 仅更新 collapsed/size/zIndex 不错误改变位置锁。

## 9. Idempotency

### API-IDEM-001 重复创建需求

期望：

- 返回相同 id；
- 不重复创建数据。

## 10. 冲突检测

### API-CONF-001 影响范围冲突查询

两个 active 任务声明重叠 impact area（如 `api:POST:/pay`）后调用：

```http
GET /graph/projects/{id}/conflicts
```

期望：

- 返回冲突列表；
- 冲突项包含两个任务 id 和重叠的 impact area；
- 生成 Issue 或 warning。

### API-CONF-002 ChangeSet 超出声明范围

提交 changedAreas 超出任务声明 impactAreas 的 ChangeSet。

期望：

- 返回警告（或 ChangeSet 标记超范围）；
- timeline 记录该警告；
- 超出部分可在任务详情查看。

## 11. 测试环境

### API-ENV-001 领取测试环境

调用：

```http
POST /api/v1/test-environments/claim
```

期望：

- 领取成功，返回环境 id 和 leaseExpiresAt；
- 环境状态变为 in_use；
- 响应中不包含明文凭证（仅返回 credentialsEndpoint）。

### API-ENV-002 一次性获取凭证

领取环境后调用：

```http
GET /api/v1/test-environments/{envId}/credentials
```

期望：

- 首次调用成功返回凭证；
- 第二次调用被拒绝（凭证一次性消费）。

### API-ENV-003 租约过期回收

Agent 领取环境后停止续约，等待租约过期。

期望：

- 租约到期后环境进入 recycling 并被自动回收（清理数据、重置状态）；
- 回收完成后环境状态回到 available；
- 环境可被再次领取。

## 12. 任务拆分建议

### API-SPLIT-001 拆分建议返回任务草案

Requirement design 当前有效批准并领取唯一 split 执行工作后，对带结构化 impact 或有效 Contract 的
DesignDoc 调用：

```http
POST /api/v1/design-docs/{designId}/suggest-split
```

期望：

- 返回任务草案列表；
- 每个开发任务草案包含 `goal`、`boundary`、`completionCriteria`、`testRequirements`、ImpactArea、依赖和
  理由，不额外生成测试 Task；
- 拆分 Agent 可用 `featureIds` 把一个 Task 绑定到一个或多个 Feature。

### API-SPLIT-002 缺少可靠拆分证据

对既无 `structuredJson.apis/tables/pages/jobs`、也无非 deprecated Contract 的 DesignDoc 调用同一接口。

期望：

- 返回 `409 WORKFLOW_STAGE_EVIDENCE_INCOMPLETE`；
- `details.missingConditions` 包含 `structured_design_or_contract`；
- 响应不包含 `strategies/suggestions`，不会生成 `src/*` 或“实现整个设计”占位草案。
