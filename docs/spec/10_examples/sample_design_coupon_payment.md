# 示例设计：支付接口优惠券抵扣设计

## 1. 设计标题

支付接口优惠券抵扣设计

## 2. 关联对象

- Requirement：订单支付支持优惠券抵扣
- Feature：支付接口支持 couponId
- Repository：order-service

## 3. 总体方案

在订单支付接口中增加可选参数 couponId。如果 couponId 为空，则沿用原支付逻辑。如果 couponId 不为空，则调用 coupon-service 校验优惠券，并使用返回的抵扣金额重新计算实际支付金额。支付成功后调用 coupon-service 核销优惠券。

## 4. 接口设计

### API-001 支付接口

| 项 | 内容 |
|---|---|
| Method | POST |
| Path | /api/orders/{orderId}/pay |
| 说明 | 提交订单支付 |

#### 请求参数

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| couponId | string | 否 | 用户选择的优惠券 ID |

#### 响应参数

| 参数 | 类型 | 说明 |
|---|---|---|
| payAmount | decimal | 实际支付金额 |
| discountAmount | decimal | 优惠券抵扣金额 |
| paymentId | string | 支付记录 ID |

#### 错误码

| 错误码 | 说明 |
|---|---|
| COUPON_NOT_FOUND | 优惠券不存在 |
| COUPON_EXPIRED | 优惠券已过期 |
| COUPON_USED | 优惠券已使用 |
| COUPON_NOT_MATCH_ORDER | 优惠券不适用于该订单 |

## 5. 数据库设计

### order_payment 增加字段

| 字段 | 类型 | 说明 |
|---|---|---|
| coupon_id | varchar(64) | 使用的优惠券 ID |
| discount_amount | decimal(12,2) | 抵扣金额 |

### 索引

| 表 | 索引 | 字段 |
|---|---|---|
| order_payment | idx_coupon_id | coupon_id |

## 6. 主要流程

```mermaid
sequenceDiagram
    participant U as User
    participant P as Payment API
    participant C as Coupon Service
    participant DB as DB

    U->>P: POST /pay couponId
    P->>C: validate coupon
    C-->>P: discountAmount
    P->>P: calculate payAmount
    P->>DB: save payment
    P->>C: redeem coupon
    P-->>U: payment result
```

## 7. 兼容性

- couponId 非必填；
- 不传 couponId 时不影响原支付流程；
- 新增字段允许为空。

## 8. 任务拆分建议

- 改造支付接口；
- 增加优惠券校验 client；
- 增加支付记录字段；
- 支付成功核销优惠券。

上述每个开发 Task 都必须内含正常路径、边界和失败路径的 `testRequirements`；后续在各自唯一测试节点中
展开多个 TestCase，不另拆“增加接口测试”任务。拆分 Agent 可按边界让一个 Task 覆盖一个或多个 Feature。
