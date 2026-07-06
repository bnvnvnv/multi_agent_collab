# 影响范围与冲突检测设计

> 版本：v0.2

## 1. 设计目标

多 Agent 并行开发时，系统必须尽早发现潜在冲突，避免集成阶段才发现接口、表结构、页面和类修改不一致。

## 2. ImpactArea

任务必须声明 ImpactArea。

格式：

```text
{area_type}:{area_key}
```

示例：

```text
api:POST:/api/orders/{orderId}/pay
class:OrderPayController
class:OrderPayService
table:order_payment
page:/payment
job:OrderTimeoutCancelJob
config:payment.coupon.enabled
path:src/modules/payment/*
```

## 3. ImpactArea 字段

```json
{
  "areaType": "api",
  "areaKey": "POST:/api/orders/{orderId}/pay",
  "changeType": "modify",
  "description": "支付接口增加 couponId 入参"
}
```

## 4. 冲突类型

| 类型 | 说明 | 严重性 |
|---|---|---|
| same_api_modify | 多个任务修改同一 API | high |
| same_table_modify | 多个任务修改同一表 | high |
| same_class_modify | 多个任务修改同一类 | medium |
| same_page_modify | 多个任务修改同一页面 | medium |
| contract_changed | 任务基于过期契约 | high |
| dependency_not_done | 前置依赖未完成 | high |
| migration_conflict | 多任务修改迁移顺序 | critical |
| broad_path_overlap | 目录级影响范围重叠 | medium |

## 5. 检测时机

系统应在以下时机检测：

- 创建任务；
- 修改任务影响范围；
- 任务提交评审；
- 任务领取；
- 提交 ChangeSet；
- Contract 变更；
- Change Request 接受。

## 6. 冲突检测伪代码

```text
for each impact_area in task:
    find active tasks in same project
    where task.status in [ready, claimed, in_progress, changeset_submitted, testing, review_failed, test_failed]
    and impact_area.area_type == current.area_type
    and impact_area.area_key overlaps current.area_key
    and task_id != current_task_id

    if found:
        create or update conflict issue
```

检测到的冲突写入 `conflicts` 表（见 `03_backend/03_DATABASE_SCHEMA.sql`）：记录 project_id、conflict_type、area_type、area_identifier、task_ids、severity、status（open/acknowledged/resolved）、detected_at 等字段；严重冲突同时生成 Issue。

## 7. Overlap 判断

### 7.1 精确匹配

```text
api:POST:/orders/pay == api:POST:/orders/pay
table:order_payment == table:order_payment
```

### 7.2 路径匹配

```text
path:src/payment/* overlaps path:src/payment/service/*
```

### 7.3 Contract 版本匹配

任务保存 contractVersion。当前 contract version > saved version 时，任务上下文可能过期。

## 8. 冲突处理策略

### 8.1 Warning

普通类冲突：

- 节点显示橙色；
- 允许继续；
- 时间线记录 warning。

### 8.2 Blocking

严重冲突：

- API 契约冲突；
- 数据库迁移冲突；
- 依赖未完成；
- 冻结 Contract 被修改。

处理：

- 任务不能 claim 或 complete；
- 生成 Issue；
- 需要人工或协调 Agent 处理。

## 9. 冲突视图

画布应支持“冲突视图”：

- 只显示橙色/红色任务；
- 显示冲突边；
- 显示冲突原因；
- 显示受影响任务和 Agent。

## 10. ChangeSet 超范围检查

检查输入来自 `POST /tasks/{taskId}/changesets` 请求体（CreateChangeSetRequest）的 `changedFiles` 与 `changedAreas` 字段：changedFiles 为变更文件路径列表，changedAreas 为影响范围列表（格式 `{areaType}:{areaKey}`）。

如果 changedAreas 不在任务声明范围内：

```json
{
  "code": "CONFLICT_DETECTED",
  "message": "ChangeSet 修改了任务边界外的影响范围",
  "details": {
    "undeclaredAreas": [
      "class:CouponExpireJob"
    ]
  }
}
```

可选策略：

- 拒绝提交；
- 接受但生成 Issue；
- 要求补充 ImpactArea；
- 创建 Change Request。

## 11. 冲突查询与 Coordinator Agent

冲突统一从 `conflicts` 表查询，接口为：

```http
GET /api/v1/graph/projects/{projectId}/conflicts?status=open
```

后续可以增加协调 Agent，定期调用该接口并自动提出处理建议。
