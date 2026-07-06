# 示例功能点：支付接口支持 couponId

## 1. 功能点名称

支付接口支持 couponId

## 2. 关联需求

- 订单支付支持优惠券抵扣

## 3. 关联验收标准

- AC-002：用户选择有效优惠券后，支付金额应正确抵扣
- AC-003：支付成功后优惠券状态变为已使用
- AC-004：使用过期优惠券时返回 COUPON_EXPIRED
- AC-005：不传 couponId 时原支付流程不受影响

## 4. 功能点概述

支付接口增加可选参数 couponId。服务端在支付前校验优惠券可用性，计算抵扣金额，并在支付成功后核销优惠券。

## 5. 功能边界

### 本功能点负责

- 支付接口入参加 couponId；
- 校验优惠券；
- 计算 payAmount 和 discountAmount；
- 保存优惠券信息；
- 支付成功后核销优惠券。

### 本功能点不负责

- 支付页展示优惠券；
- 查询可用优惠券接口；
- 退款恢复优惠券；
- 优惠券后台配置。

## 6. 相关对象

- API：POST /api/orders/{orderId}/pay
- 类：OrderPayController、OrderPayService、CouponServiceClient
- 表：order_payment
