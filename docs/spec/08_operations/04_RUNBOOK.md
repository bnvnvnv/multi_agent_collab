# 运维 Runbook

## 1. 服务不可用

检查：

1. 后端进程；
2. 数据库连接；
3. 环境变量；
4. 日志；
5. 最近部署。

处理：

- 重启后端；
- 回滚版本；
- 恢复数据库连接。

## 2. API Key 认证大量失败

检查：

- 是否 Key 泄漏；
- 是否配置错误；
- 是否过期；
- 是否攻击。

处理：

- 临时限流；
- 禁用可疑 Key；
- 通知用户重新生成 Key。

## 3. 任务长时间 claimed

检查：

```sql
SELECT * FROM task_leases WHERE status='active' AND expires_at < now();
```

处理：

- 自动释放过期租约；
- 通知 Agent；
- 标记任务可重新领取。

## 4. Outbox 堆积

检查：

```sql
SELECT status, count(*) FROM event_outbox GROUP BY status;
```

处理：

- 重启 worker；
- 检查错误日志；
- 增加重试。

## 5. 画布状态不一致

处理：

1. 查业务对象状态；
2. 重新计算 CanvasNode visual_status；
3. 重放最近事件；
4. 如果必要，重新生成画布视图。

## 6. 任务无法 complete

处理：

1. 调用 next-actions；
2. 查看 missing conditions；
3. 查看 linked issues；
4. 查看 required tests；
5. 查看 review status；
6. 查看 context snapshot。

## 7. 数据库空间增长

可能来源：

- TimelineEvent；
- AuditLog；
- TestEvidence；
- EventOutbox。

处理：

- 清理已发布 outbox；
- 归档旧 AuditLog；
- 大型 evidence 移入对象存储。
