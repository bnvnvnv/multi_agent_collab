# 示例任务契约：改造订单支付接口

## 1. 任务名称

改造订单支付接口支持优惠券抵扣

## 2. 关联对象

- Requirement：订单支付支持优惠券抵扣
- Feature：支付接口支持 couponId
- DesignDoc：支付接口优惠券抵扣设计
- API Contract：POST /api/orders/{orderId}/pay
- Data Contract：order_payment 增加 coupon_id 和 discount_amount

## 3. 任务目标

支付接口支持传入 couponId，完成优惠券校验、金额抵扣、支付记录保存和优惠券核销。

## 4. 任务边界

### 本任务负责

- 修改 POST /api/orders/{orderId}/pay；
- 增加 couponId 入参；
- 调用 CouponServiceClient 校验优惠券；
- 计算 discountAmount 和 payAmount；
- order_payment 保存 coupon_id 和 discount_amount；
- 支付成功后核销优惠券；
- 增加单元测试和接口测试。

### 本任务不负责

- 支付页 UI；
- 查询可用优惠券接口；
- 退款恢复优惠券；
- 优惠券后台配置。

## 5. 影响范围

| 类型 | 标识 | 变更类型 | 说明 |
|---|---|---|---|
| api | POST:/api/orders/{orderId}/pay | modify | 增加 couponId |
| class | OrderPayController | modify | 接收参数 |
| class | OrderPayService | modify | 金额计算 |
| class | CouponServiceClient | create | 调用优惠券服务 |
| table | order_payment | modify | 新增字段 |

## 6. 实现契约

### 接口

| Method | Path | 说明 |
|---|---|---|
| POST | /api/orders/{orderId}/pay | 订单支付，支持优惠券抵扣 |

### 入参

| 参数 | 类型 | 必填 | 说明 |
|---|---|---|---|
| couponId | string | 否 | 优惠券 ID，不传时按原流程支付 |

### 出参

| 参数 | 类型 | 说明 |
|---|---|---|
| payAmount | decimal | 实际支付金额 |
| discountAmount | decimal | 优惠券抵扣金额 |

### 表结构

| 表 | 字段 | 类型 | 说明 |
|---|---|---|---|
| order_payment | coupon_id | varchar(64) | 使用的优惠券 ID，可空 |
| order_payment | discount_amount | decimal(10,2) | 抵扣金额，默认 0 |

## 7. 依赖任务

| 任务 | 关系 | 说明 |
|---|---|---|
| order_payment 表结构变更任务 | 前置 | coupon_id、discount_amount 字段先落库 |
| 查询可用优惠券接口任务 | 并行 | 前端选券依赖，不阻塞本任务 |

## 8. 交付物

- ChangeSet：order-service 支付接口改造 ChangeSet ID
- Commit：见 ChangeSet 中 commit 记录
- 测试用例：优惠券抵扣测试用例 ID
- 测试结果：对应 TestRun ID
- 评审记录：Task development ReviewRound ID（Revision 固化当前 ChangeSet）

> commit 记录使用 changeset_template.md 承载、测试记录使用 test_case_template.md + test_run_template.md 承载，任务契约中仅引用其 ID。

## 9. 完成标准

- 接口支持 couponId；
- 有效优惠券可正确抵扣；
- 过期优惠券返回 COUPON_EXPIRED；
- 已使用优惠券返回 COUPON_USED；
- 不传 couponId 时原支付流程不受影响；
- 必要测试全部通过；
- Task development、verification 与 acceptance 对抗评审均为当前有效批准，且 acceptance 批准事务已完成 Task。

## 10. 测试要求

- 有效优惠券抵扣成功；
- couponId 为空；
- 优惠券过期；
- 优惠券已使用；
- 优惠券不属于当前用户；
- 金额不能小于 0；
- 并发支付不能重复核销。

## 11. 风险和注意事项

- 优惠券服务不可用时支付需明确降级策略（拒绝使用优惠券支付并返回明确错误，而不是静默不抵扣）；
- 并发支付可能重复核销同一优惠券，核销需幂等并加唯一约束；
- 金额计算涉及资金，抵扣后 payAmount 不得小于 0，需服务端强校验；
- order_payment 新增字段需兼容存量数据，历史记录 discount_amount 默认 0。
