# 可观测性与告警

版本：v0.3
更新日期：2026-07-11

## 1. 探针职责

| 端点 | 成功 | 失败 | 用途 |
|---|---:|---:|---|
| `/api/v1/livez` | 200 | 进程不可达 | 进程存活与重启判定 |
| `/api/v1/readyz` | 200 | 503 | 入口摘流、滚动发布门禁 |
| `/api/v1/health` | 200 | 503 | 兼容路径，语义等同 readiness |
| `/internal/metrics` | 200 | 抓取失败 | Prometheus 内部抓取 |

`readyz` 使用 500ms 总预算并返回三个检查：

- `database`：数据库查询可用；
- `migrations`：本地和数据库 Migration 集合、checksum 与最新 head 完全一致；
- `workers`：生产必需 Worker 已运行、至少成功一次且最后成功时间未超过各自 freshness 上限。

常见 `details.*.reason` 包括 `timeout`、`schema_migrations_missing`、`migration_checksum_mismatch`、
`migration_file_missing`、`schema_behind`、`never_succeeded`、`last_success_stale` 和 `state_failed`。响应不输出
Migration checksum、Worker 内部错误或凭据。

## 2. Metrics 暴露边界

`/internal/metrics` 返回原生 Prometheus 文本，不使用业务 API envelope。生产必须满足：

1. Prometheus 从私有网络直接访问 Backend；
2. 公共 Nginx/Ingress 对 `/internal/*` 返回 `404`；
3. NetworkPolicy/安全组只允许监控采集器访问 Backend 指标端口；
4. 不给该路径增加用户可控高基数标签。

Compose 网络内的抓取目标示例：

```yaml
scrape_configs:
  - job_name: multi-agent-collab
    metrics_path: /internal/metrics
    static_configs:
      - targets: [backend:3000]
```

## 3. 指标目录

| 指标 | 关键标签 | 含义 |
|---|---|---|
| `collab_http_requests_total` | method, path, status | 规范路由维度的请求量 |
| `collab_http_request_duration_seconds` | method, path, status | HTTP 延迟直方图 |
| `collab_http_errors_total` | method, path, status, code | 有界应用错误码计数 |
| `collab_pg_pool_connections` | state | total/idle/waiting 连接数 |
| `collab_queue_items` | queue, state | Outbox/Webhook 队列积压 |
| `collab_presence_sessions` | state | active/expired Presence lease |
| `collab_worker_leases` | worker, state | active/stale 持久 Worker lease |
| `collab_runtime_worker_ready` | worker | Worker freshness readiness，0/1 |
| `collab_runtime_worker_state` | worker, state | registered/starting/running/stopped/failed/disabled |
| `collab_runtime_worker_last_success_timestamp_seconds` | worker | 最近成功周期时间 |
| `collab_runtime_worker_last_error_timestamp_seconds` | worker | 最近错误时间 |
| `collab_runtime_worker_cycles` | worker, result | 成功/失败周期数 |
| `collab_metrics_collection_errors_total` | collector | 指标采集器自身错误 |
| `collab_node_*` | prom-client 默认标签 | Node.js 进程与事件循环指标 |

HTTP `path` 使用 Express 路由模板，未知/未匹配路径归一化；Principal 只在日志中记录
`anonymous/account/agent/runner` 分类，不进入用户 ID 标签。

## 4. 初始告警基线

以下是部署起点，不是经过容量压测确认的最终 SLO。上线后应按真实基线调整持续时间和阈值。

```promql
# 任一副本的 Prometheus scrape 连续失败
min_over_time(up{job="multi-agent-collab"}[2m]) == 0

# 使用 blackbox exporter 独立探测 /api/v1/readyz
probe_success{probe="collab_readyz"} == 0

# 必需 Worker 不 ready
collab_runtime_worker_ready == 0

# Outbox/Webhook dead letter 出现
sum(collab_queue_items{state="dead_letter"}) > 0

# delivery lease 长时间 stale
sum(collab_worker_leases{state="stale"}) > 0

# PostgreSQL pool 有等待者
max_over_time(collab_pg_pool_connections{state="waiting"}[5m]) > 0

# 指标采集本身失败
increase(collab_metrics_collection_errors_total[10m]) > 0

# 5xx 比率（低流量环境需同时设置最小请求量）
sum(rate(collab_http_requests_total{status=~"5.."}[5m]))
/
clamp_min(sum(rate(collab_http_requests_total[5m])), 1) > 0.02
```

应另外对 `RATE_LIMITED`、`migration_checksum_mismatch`、`last_success_stale`、Webhook dead letter 和
备份/恢复演练失败建立事件通知。

## 5. 结构化日志

生产默认 `LOG_REQUESTS=true`，每行一个 JSON record。HTTP 请求记录包含：

```text
timestamp, level, event, requestId, method, path, status,
durationMs, principal, errorCode, aborted
```

日志层会递归脱敏 Authorization、Cookie、API/raw/private/idempotency key、Credential、CSRF、Password、
Secret、Token、请求 body 和 PostgreSQL URL 密码；同时限制字符串长度、对象深度、字段数和数组长度。
禁止在上游代理重新记录请求 body 或认证 Header，也不要依赖脱敏替代正确的日志字段设计。

建议用 `requestId` 关联 HTTP 日志、AuditLog、Timeline 和客户端错误。401/403 拒绝会独立写审计，即使业务事务
没有开始或已经回滚。

## 6. 排障顺序

### Readiness 503

1. 查看 `readyz.checks` 和 reason；
2. database 失败先检查连接、DNS、证书和 Pool waiting；
3. migrations 失败比较镜像 Git revision 与数据库，禁止篡改 SQL 或 `schema_migrations`；
4. workers 失败检查对应 `collab_runtime_worker_*`、队列积压和 lease；
5. 修复后等待 Worker 至少成功一个周期，再恢复流量。

### 实时事件延迟

1. 检查 `event_delivery` readiness 和最后成功时间；
2. 检查 `event_outbox` pending/processing/dead_letter；
3. 检查 stale worker lease；
4. 确认代理 SSE buffering 已关闭、read timeout 足够长；
5. 用项目 Timeline 与 sequence 判断是未写 Outbox、未投递还是客户端补偿失败。

### 登录或 API 大量 429

1. 按 error code 与路径检查 `collab_http_errors_total`；
2. 校验全部副本限流参数和 HMAC Key 一致；
3. 检查 `TRUST_PROXY_HOPS` 与入口转发头，避免所有用户被归为同一错误 IP；
4. 尊重 `Retry-After`，不要通过重启或删表绕过计数。

### 指标抓取失败

1. 从 Prometheus 网络直接请求 Backend `/internal/metrics`；
2. 公网返回 404 是正确行为；
3. 检查 `collab_metrics_collection_errors_total` 和 PostgreSQL collector 日志；
4. 指标端点失败不得影响业务请求，但持续失败必须告警。
