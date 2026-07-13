# 数据库设计说明

> 版本：v0.4

## 1. 数据库选择

推荐 PostgreSQL。

原因：

- 事务稳定；
- JSONB 支持好；
- 内置全文搜索可直接支撑系统检索；
- 递归查询和索引能力强；
- 适合关系 + 半结构化数据混合模型。

## 2. 通用字段

大多数业务表包含：

```text
id UUID PRIMARY KEY
project_id UUID
created_at TIMESTAMPTZ
updated_at TIMESTAMPTZ
deleted_at TIMESTAMPTZ NULL
created_by_account_id UUID
created_by_api_key_id UUID
created_by_agent_id UUID
updated_by_account_id UUID
version INT
```

## 3. 文档版本表

需求、功能点、设计、任务都需要版本表：

```text
entity_id
version
markdown_snapshot
structured_json_snapshot
change_summary
created_by
created_at
```

文档版本表和阶段 Revision 均为 append-only，并保存数据库计算的 `content_hash`。评审先创建
`review_rounds`，由轮次固定 `target_type + target_id + target_stage + revision_id + revision_number`；
`reviews.review_round_id` 再绑定该轮次。兼容目标字段不能替代 ReviewRound，也不能指向可变当前对象。

## 4. 状态字段

状态字段建议使用 text + 应用层枚举，也可以使用 PostgreSQL enum。推荐 text，便于迭代。v0.2 起所有核心状态列使用 canonical 枚举并加 CHECK 约束（见 `03_DATABASE_SCHEMA.sql`）。冲突检测结果落库到 `conflicts` 表（conflict_type、area_type、area_identifier、task_ids、status 等）。

## 5. JSONB 使用原则

适合放入 JSONB 的内容：

- structured_json；
- request_schema；
- response_schema；
- test steps；
- comments_json；
- payload；
- layout style。

不适合只放 JSONB 的内容：

- 状态；
- 关联关系；
- 权限；
- 时间线；
- 任务依赖；
- 影响范围；
- 搜索核心字段。

## 6. 索引建议

必须建立索引：

- project_id；
- status；
- target_type + target_id；
- actor_account_id；
- created_at；
- entity_id + version；
- task_id；
- requirement_id；
- feature_id；
- design_id；
- changeset_id；
- issue status。

## 7. 软删除

业务对象采用软删除：

- deleted_at 不为空表示已删除；
- 默认查询排除软删除；
- 时间线和审计不删除。

## 8. 幂等表

创建类 API 使用 `idempotency_records`：

```text
account_id
idempotency_key
scope
request_hash
response_snapshot
expires_at
```

字段名统一为 `idempotency_key`，唯一键为 `(account_id, idempotency_key, scope)`（幂等键按账户隔离）。同一账户同一 key 重复请求时返回相同结果。

## 9. 事件 Outbox

使用 `event_outbox` 记录待发布事件：

```text
id
event_type
payload
status
retry_count
created_at
published_at
```

## 10. 关系表

多对多关系必须建关系表，例如：

- requirement_repositories；
- requirement_features；
- feature_design_docs；
- feature_tasks；
- task_contract_links；
- workflow_stage_revision_bases；
- issue_links；
- change_request_links。

## 11. 画布表

画布表只保存视图信息：

- canvas_nodes；
- canvas_edges；
- canvas_views。

业务关系不依赖 canvas_edges。

`canvas_nodes.position_locked BOOLEAN NOT NULL DEFAULT false` 区分自动布局坐标和用户确认坐标：

- 新节点和从未被用户移动的节点保持 `false`；投影物化在新增 Task 分支或拓扑变化时更新其 x/y，使每个
  Task 交付分支同一行，并重新计算未锁定 Requirement 三节点根链的垂直中心；
- `041_canvas_position_lock.sql` 以 `updated_at > created_at` 保守识别升级前被用户 PATCH 或保存布局触碰过
  的视图并回填为 `true`；旧物化刷新不修改 `updated_at`，因此纯自动物化节点保持未锁定。该回填宁可
  保留少量只改过折叠/尺寸节点的当前坐标，也不能静默破坏可能存在的历史人工布局；
- 节点 PATCH 包含 x/y 时，在同一事务把 `position_locked` 置为 `true`；批量保存布局时，每个提交坐标的
  节点同样置为 `true`；
- 常规投影刷新只覆盖 `position_locked=false` 的 x/y；锁定节点的坐标必须保留，状态、样式和投影摘要仍
  正常刷新；
- `position_locked` 只表达 CanvasView 内的位置所有权，不能进入 canonical graph、完成 Gate 或冲突判断。

## 12. 数据保留

建议：

- TimelineEvent 永久保留或长期保留；
- AuditLog 至少保留 180 天；
- API Key 原文不保存；
- Test Evidence 大文件放对象存储，DB 保存引用。

## 13. 子系统扩展表

测试数据与环境子系统（test-env 模块）使用以下表，详细定义见 `02_architecture/10_TEST_DATA_ENVIRONMENT_DESIGN.md`：

- test_data_snapshots；
- test_environments；
- test_environment_pools；
- reproduction_packages；
- test_data_audit_logs。

任务拆分建议引擎（task-splitting 模块）在 `tasks` 表上扩展 estimated_complexity、estimated_hours、recommended_agent_type、priority_score、created_from_template、split_reasoning 字段，任务依赖复用既有 TaskDependency 对象，详细定义见 `02_architecture/09_TASK_SPLITTING_DESIGN.md`。

## 14. 六阶段评审与工作占用

六阶段主流程的数据库事实分为三层：

| 层 | 表 | 约束 |
|---|---|---|
| 不可变证据 | `workflow_stage_revisions` | Requirement 只允许 analysis/design/split；Task 只允许 development/verification/acceptance |
| 前序绑定 | `workflow_stage_revision_bases` | 保存本 Revision 基于的前序 approved ReviewRound；共享 Task 可绑定多个 Requirement split |
| 对抗评审 | `review_rounds`、`reviews` | 每轮固定真实 scope、stage 和 Revision；一个 scope/stage 同时至多一个 open round |

`feature_stage_revisions` 及其已关闭 ReviewRound 只保留历史审计读取，不再接受提交、整改或复核写入，也不再
作为新主流程的派生来源。`043_retire_legacy_feature_stage_writes.sql` 在同一事务中把遗留 open Feature
ReviewRound 标为 `superseded`、释放 active Feature WorkAssignment，并用数据库约束阻止它们重新打开或领取。
Feature 是 requirement design Revision 内的版本化结构化产物；Task 与 Feature 覆盖关系在 split Revision
中固化。

ChangeSet 只作为 Task development 阶段的代码/Git/CI 证据，不再创建独立 ReviewRound。Task development
ReviewRound 的终态结论同步投影到当前 ChangeSet `status/review_status`。`044_retire_changeset_reviews.sql`
把遗留 open ChangeSet ReviewRound 标为 `superseded`、释放其 active review WorkAssignment，并以数据库约束
禁止重新创建或打开 target=changeset 的 ReviewRound；已关闭历史记录继续只读审计。

工作领取与产品开发任务必须分开：

- Task 代码编写使用 `task_leases`，领取时生成 `context_snapshots`；
- analysis/design/split/test/acceptance 和 review 使用 `work_assignments`；
- review assignment 的 `work_key` 包含 ReviewRound id，旧轮次占用不能阻塞新轮次；
- active assignment 的持有人由 account/API Key/Agent Identity 三元组精确确定；
- assignment 的 completed/released/expired 只表示执行占用结束，不是阶段批准或业务完成证据。
