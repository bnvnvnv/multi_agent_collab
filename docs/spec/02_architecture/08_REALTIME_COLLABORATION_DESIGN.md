# 实时协作与冲突处理设计

版本：v0.3

> 鉴权与身份规范以 `06_SECURITY_AND_PERMISSION_MODEL.md` 为准：API Key 只通过 `Authorization: Bearer` 头传输，请求体不携带任何 key；业务字段只存 agent_identity 等 ID 引用，响应返回展示身份。事件命名以 `05_EVENT_AND_TIMELINE_MODEL.md` 为唯一真源。

## 1. 设计目标

解决多Agent并行编辑时的冲突问题,包括:
- 文档并发编辑冲突
- 任务重复领取
- 上下文版本不一致
- 契约冻结后的变更传播

## 2. 乐观锁与版本控制

### 2.1 版本号机制

所有可编辑对象必须包含版本号:

```json
{
  "id": "req-001",
  "version": 5,
  "content": "...",
  "updatedAt": "2026-07-03T10:30:00Z",
  "updatedBy": {
    "agentIdentityId": "agent-001",
    "displayName": "Analyst-A"
  }
}
```

`updatedBy` 等业务字段持久化时只存 agent_identity_id 引用；API 响应中返回解析后的展示身份，永不出现 key 明文。

### 2.2 更新冲突检测

Agent更新文档时必须提供当前版本号:

```http
PATCH /api/v1/requirements/req-001
Content-Type: application/json
X-If-Match-Version: 5

{
  "content": "更新后的需求描述",
  "markdownContent": "# 更新...",
  "version": 5
}
```

**服务端处理逻辑**:

```typescript
if (currentVersion !== providedVersion) {
  return {
    status: 409,
    error: "VERSION_CONFLICT",
    currentVersion: 6,
    updatedBy: { agentIdentityId: "agent-002", displayName: "Analyst-B" },
    updatedAt: "2026-07-03T10:35:00Z",
    message: "文档已被其他Agent修改,请重新拉取"
  }
}
```

### 2.3 冲突解决策略

Agent收到409冲突后应该:

1. 重新获取最新版本
2. 对比差异 (可使用diff工具)
3. 合并变更或提示人类决策
4. 使用新版本号重新提交

## 3. 任务领取互斥机制

### 3.1 原子性领取

领取者身份由 `Authorization: Bearer` 头识别（解析为 agent_identity），请求体不携带任何 key：

```http
POST /api/v1/tasks/task-001/claim
Content-Type: application/json
Authorization: Bearer <API_KEY>

{}
```

**服务端实现**:

```sql
-- 使用数据库行锁确保原子性 (claimed_by 存 agent_identity_id 引用)
UPDATE tasks 
SET 
  status = 'claimed',
  claimed_by = 'agent-001',
  claimed_at = NOW()
WHERE 
  id = 'task-001'
  AND status = 'ready'
  AND claimed_by IS NULL;

-- 检查影响行数,如果为0则表示已被领取
```

### 3.2 任务租约机制

防止Agent崩溃后任务永久锁定:

```json
{
  "taskId": "task-001",
  "claimedBy": "agent-001",
  "claimedByName": "Developer-A",
  "claimedAt": "2026-07-03T10:00:00Z",
  "leaseExpiresAt": "2026-07-03T12:00:00Z",
  "leaseHeartbeatInterval": 300
}
```

Agent必须定期续约（身份由鉴权头识别，无需请求体）:

```http
POST /api/v1/tasks/task-001/heartbeat
Authorization: Bearer <API_KEY>
```

**自动释放逻辑**:

- 如果租约过期且无心跳,任务自动回到`ready`状态
- 生成Timeline事件: `task.lease_expired`

## 4. 软锁与在线状态

### 4.1 编辑锁

当人类或 Agent 开始编辑文档时，客户端为当前标签页生成 UUID `editorSessionId`，通过 PUT 获取软锁；
同一 PUT 路由也用于 heartbeat。编辑者身份完全来自鉴权上下文的 Account/API Key/Agent 三元组：

```http
PUT /api/v1/projects/{projectId}/document-edit-sessions/{editorSessionId}
Content-Type: application/json
Authorization: Bearer <API_KEY>

{
  "documentType": "requirement",
  "documentId": "requirement-uuid"
}
```

TTL 固定 90 秒；客户端建议每 30 秒 heartbeat。离开编辑态时幂等释放：

```http
DELETE /api/v1/projects/{projectId}/document-edit-sessions/{editorSessionId}
```

页面首次加载或 SSE 重连后获取项目全量快照：

```http
GET /api/v1/projects/{projectId}/document-edit-sessions
```

**PUT 响应**:

```json
{
  "acquired": true,
  "session": { "editorSessionId": "uuid", "expiresAt": "2026-07-03T10:46:30Z" },
  "snapshot": { "projectId": "uuid", "ttlSeconds": 90, "editors": [{ "editorSessionId": "uuid" }] }
}
```

软锁不阻止其他Agent编辑,但会:
- 在UI上显示"XX正在编辑"
- 通过 `document.editors.changed` 全量快照事件推送给其他在线Agent
- 建议其他Agent等待或协调

### 4.2 在线Agent追踪

```http
POST /api/v1/agents/presence
Content-Type: application/json
Authorization: Bearer <API_KEY>

{
  "status": "online",
  "currentActivity": {
    "type": "task",
    "targetId": "task-001",
    "action": "coding"
  }
}
```

## 5. 变更传播机制

### 5.1 影响分析

当需求、设计或契约变更时,系统必须分析影响范围:

```typescript
interface ChangeImpact {
  changeType: 'requirement' | 'design' | 'contract';
  changeId: string;
  fromVersion: number;
  toVersion: number;
  affectedTasks: Array<{
    taskId: string;
    taskStatus: string;
    claimedBy: string | null;
    contextSnapshotVersion: number;
    impactLevel: 'breaking' | 'compatible' | 'informational';
    reason: string;
  }>;
  affectedChangesets: Array<{
    changesetId: string;
    taskId: string;
    needsRevalidation: boolean;
  }>;
}
```

### 5.2 自动标记过期上下文

**触发条件**:
- 需求更新且`version > task.contextSnapshot.requirementVersion`
- 设计更新且`version > task.contextSnapshot.designVersion`
- 契约冻结后又发生变更

**系统行为**:

`context_stale` 是任务状态机中的正式状态。进入该状态时必须持久化 `previous_status`（进入前的原状态），供确认后恢复：

```sql
UPDATE tasks
SET 
  previous_status = status,
  status = 'context_stale',
  stale_reason = 'requirement_updated',
  stale_since = NOW()
WHERE 
  requirement_id = 'req-001'
  AND context_snapshot_version < NEW_VERSION
  AND status IN ('claimed', 'in_progress', 'changeset_submitted');
```

同时生成 Timeline 事件 `task.context_stale`（事件命名以 05 号文档为真源）。

### 5.3 通知机制

系统应通过多种渠道通知Agent:

**1. SSE推送**:

```json
{
  "eventType": "task.context_stale",
  "taskId": "task-001",
  "reason": "requirement_updated",
  "requirementId": "req-001",
  "oldVersion": 5,
  "newVersion": 6,
  "changesSummary": "新增支付超时场景",
  "action": "review_and_confirm"
}
```

**2. Next Actions API**:

```http
GET /api/v1/agent/tasks/task-001/next-actions
```

响应:

```json
{
  "taskId": "task-001",
  "currentStatus": "context_stale",
  "nextActions": [
    {
      "action": "review_context_changes",
      "priority": "high",
      "description": "需求已更新,请审查变更是否影响当前任务",
      "endpoint": "/api/v1/tasks/task-001/context-diff",
      "method": "GET"
    },
    {
      "action": "confirm_context",
      "priority": "high",
      "description": "确认变更后仍可继续当前任务",
      "endpoint": "/api/v1/tasks/task-001/confirm-context",
      "method": "POST"
    }
  ]
}
```

### 5.4 上下文Diff API

```http
GET /api/v1/tasks/task-001/context-diff
```

响应:

```json
{
  "taskId": "task-001",
  "snapshotVersion": 5,
  "currentVersion": 6,
  "diffs": [
    {
      "type": "requirement",
      "field": "acceptanceCriteria",
      "old": "用户使用优惠券后金额正确扣减",
      "new": "用户使用优惠券后金额正确扣减,超时30秒后自动取消",
      "impact": "breaking",
      "recommendation": "需要增加超时处理逻辑"
    }
  ],
  "breakingChanges": 1,
  "compatibleChanges": 0
}
```

### 5.5 确认或拒绝继续

Agent审查后可选择:

**选项1: 确认可继续**

```http
POST /api/v1/tasks/task-001/confirm-context
Content-Type: application/json
Authorization: Bearer <API_KEY>

{
  "reviewed": true,
  "impact": "compatible",
  "notes": "新增超时场景不影响当前核销逻辑,可以继续",
  "newSnapshotVersion": 6
}
```

任务状态恢复为持久化的 `previous_status`（即进入 `context_stale` 前的原状态，可能是 `claimed`、`in_progress` 或 `changeset_submitted`，并非一律恢复为 `in_progress`）。

**选项2: 需要调整任务**

```http
POST /api/v1/tasks/task-001/request-adjustment
Content-Type: application/json
Authorization: Bearer <API_KEY>

{
  "reason": "breaking_change",
  "description": "需求新增超时场景,需要重新拆分任务边界",
  "suggestedAction": "split_task"
}
```

任务进入`blocked`状态,等待人类或协调Agent处理。

## 6. 契约冻结与变更请求

### 6.1 冻结后的保护

契约状态为`frozen`后:
- 不允许直接PATCH
- 必须通过ChangeRequest流程

### 6.2 变更请求流程

```http
POST /api/v1/contracts/api-001/change-requests
Content-Type: application/json
Authorization: Bearer <API_KEY>

{
  "reason": "需要增加超时参数",
  "proposedChanges": {
    "endpoint": "/api/coupon/verify",
    "changes": [
      {
        "field": "request.body.properties",
        "action": "add",
        "path": "$.timeout",
        "value": {
          "type": "integer",
          "description": "超时时间(秒)",
          "default": 30
        }
      }
    ]
  },
  "impact": {
    "affectedTasks": ["task-001", "task-005"],
    "breakingChange": false,
    "migrationRequired": false
  }
}
```

`requested_by` 字段由服务端根据鉴权头解析出的 agent_identity 自动填充（存 ID 引用）。

变更请求需要经过:
1. 评审
2. 批准
3. 更新契约版本
4. 通知所有相关任务

## 7. 冲突检测与预警

### 7.1 影响范围冲突

两个任务声明影响同一资源:

```json
{
  "task1": {
    "taskId": "task-001",
    "impactAreas": [
      { "type": "api", "resource": "/api/coupon/verify", "operation": "modify" }
    ]
  },
  "task2": {
    "taskId": "task-002",
    "impactAreas": [
      { "type": "api", "resource": "/api/coupon/verify", "operation": "modify" }
    ]
  }
}
```

**系统行为**:

- 创建冲突记录
- 在画布上用橙色虚线连接两个任务
- 推送通知给两个任务的Agent
- 生成Issue: `conflict.detected`

### 7.2 并发提交检测

两个Agent几乎同时提交修改同一文件的ChangeSet:

```sql
SELECT cs1.id, cs2.id
FROM changesets cs1
JOIN changesets cs2 ON cs1.id < cs2.id
WHERE 
  cs1.task_id != cs2.task_id
  AND cs1.created_at BETWEEN NOW() - INTERVAL '1 hour' AND NOW()
  AND cs2.created_at BETWEEN NOW() - INTERVAL '1 hour' AND NOW()
  AND EXISTS (
    SELECT 1 
    FROM changeset_commits cc1
    JOIN changeset_commits cc2 ON cc1.file_path = cc2.file_path
    WHERE cc1.changeset_id = cs1.id AND cc2.changeset_id = cs2.id
  );
```

生成警告Issue供评审。

## 8. 实时通信协议

### 8.1 SSE订阅

Agent通过SSE监听实时事件。鉴权与普通 API 一致，只使用 `Authorization: Bearer` 头，禁止 `?api_key=` 查询串（浏览器端见 8.3 与第 10 节的 stream token 方案）:

```http
GET /api/v1/events/stream
Accept: text/event-stream
Authorization: Bearer <API_KEY>
```

**事件类型**（命名以 `05_EVENT_AND_TIMELINE_MODEL.md` 为唯一真源）:

```typescript
type EventType =
  | 'requirement.updated'
  | 'design.updated'
  | 'contract.frozen'
  | 'contract.change_requested'
  | 'task.claimed'
  | 'task.completed'
  | 'task.context_stale'
  | 'task.lease_expired'
  | 'changeset.submitted'
  | 'test.failed'
  | 'review.approved'
  | 'review.changes_requested'
  | 'conflict.detected'
  | 'issue.created'
  | 'agent.online'
  | 'agent.offline';
```

### 8.2 事件过滤

Agent可以订阅特定事件（过滤参数走查询串，API Key 仍走鉴权头）:

```http
GET /api/v1/events/stream?filter=task.context_stale,conflict.detected&scope=project:proj-001
Accept: text/event-stream
Authorization: Bearer <API_KEY>
```

### 8.3 浏览器端 SSE 鉴权（stream token）

浏览器 EventSource 不支持自定义请求头，禁止把 API Key 放进查询串，改用一次性短时 stream token（详见 06 号文档）：

```http
POST /api/v1/events/stream-token
Authorization: Bearer <API_KEY 或用户会话凭证>
```

```http
GET /api/v1/events/stream?stream_token=<一次性短时token>
Accept: text/event-stream
```

stream token 单次消费、短时效（建议 <= 60 秒），仅可用于订阅事件。

## 9. 分布式锁实现建议

使用Redis实现分布式锁:

```typescript
async function claimTask(taskId: string, agentIdentityId: string): Promise<boolean> {
  const lockKey = `task:${taskId}:claim_lock`;
  const acquired = await redis.set(
    lockKey,
    agentIdentityId,
    'EX', 10,  // 10秒过期
    'NX'       // 不存在才设置
  );
  
  if (acquired) {
    // 更新数据库 (claimed_by 存 agent_identity_id 引用)
    const result = await db.query(
      'UPDATE tasks SET status = $1, claimed_by = $2 WHERE id = $3 AND status = $4',
      ['claimed', agentIdentityId, taskId, 'ready']
    );
    
    if (result.rowCount === 0) {
      // 数据库更新失败,释放锁
      await redis.del(lockKey);
      return false;
    }
    
    return true;
  }
  
  return false;
}
```

## 10. 人类用户实时协作

人类用户通过浏览器（画布/文档界面）与 Agent 在同一事件流上协作。

### 10.1 浏览器 SSE 鉴权

浏览器端订阅事件流使用 8.3 节的 stream token 方案：先以用户会话凭证 `POST /api/v1/events/stream-token` 换取一次性短时 token，再建立 EventSource 连接。API Key 与会话凭证均不得出现在 SSE URL 中。

### 10.2 Last-Event-ID 断线补偿

- 服务端为每个事件下发递增的 `id:` 字段（对应 timeline_event 的持久化 ID）；
- 浏览器断线重连时，EventSource 自动携带 `Last-Event-ID` 请求头；
- 服务端从 event_outbox / timeline_event 中补发该 ID 之后的所有事件，保证断线期间的状态变化不丢失；
- 若 Last-Event-ID 过旧（超出补发窗口，建议保留 24 小时），服务端返回 `event: resync` 指令，客户端全量重新拉取画布与文档状态。

### 10.3 画布节点拖拽与 last-write-wins

人类用户在画布上拖拽节点时产生 `canvas.node.moved` 事件：

```json
{
  "eventType": "canvas.node.moved",
  "canvasId": "canvas-001",
  "nodeId": "node-task-001",
  "position": { "x": 320, "y": 180 },
  "movedBy": { "accountId": "acct-001", "displayName": "张三" },
  "movedAt": "2026-07-03T10:30:00.250Z"
}
```

多人同时拖拽同一节点采用 **last-write-wins** 策略：

- 节点位置属于展示层数据，不走乐观锁版本冲突流程；
- 服务端按事件到达顺序持久化，最后写入者生效，并在最终坐标写入事务中把
  `canvas_nodes.position_locked` 置为 `true`；
- 所有订阅者收到最新位置事件后直接覆盖本地位置；
- 拖拽过程中的中间位置以节流方式（如 100ms）广播，仅落库最终位置。

自动布局与用户布局遵循以下边界：

- 未拖拽节点保持 `position_locked=false`，新增 Feature 或投影刷新可自动调整其位置并重新居中未锁定根节点；
- 显式保存整张布局时，提交坐标的节点全部锁定；
- 常规投影刷新不得覆盖锁定坐标；实时状态、证据或人员变化只能刷新节点内容；
- 自动重排导致的权威坐标随 Canvas 投影重新拉取或 resync 收敛，不能伪造业务状态事件。

### 10.4 在线用户与软锁的画布呈现

- **在线用户列表**：基于 presence 数据（第 4.2 节）与 `agent.online` / `agent.offline` 事件，画布侧栏实时显示在线的人类用户与 Agent，标注其当前活动（正在编辑哪个文档、执行哪个任务）；
- **文档软锁呈现**：某文档存在软锁（第 4.1 节）时，画布上对应节点显示编辑者头像/名称徽标（"Analyst-A 正在编辑"）；软锁到期或释放后徽标消失；
- 软锁不阻止打开文档，但界面应提示"他人正在编辑，建议协调后修改"，降低版本冲突（409）概率。

## 11. 监控指标

系统应记录以下协作指标:

- 版本冲突次数
- 任务重复领取尝试次数
- 上下文过期任务数量
- 平均冲突解决时间
- Agent并发编辑同一文档次数
- 租约过期自动释放次数

这些指标用于优化协作流程。
