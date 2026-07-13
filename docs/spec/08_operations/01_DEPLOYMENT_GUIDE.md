# 部署指南

版本：v0.4
更新日期：2026-07-13

## 1. 发布拓扑

基线拓扑由 PostgreSQL、一个或多个 Backend 副本和同源 Nginx/Frontend 组成：

```text
Browser / Agent
  -> TLS ingress
  -> frontend (static assets + /api reverse proxy)
  -> backend replicas
  -> PostgreSQL 16
```

PostgreSQL 是业务事实、Migration、Session、幂等结果、分布式限流、Presence、Outbox 和 Worker lease
的共享存储。多副本不依赖进程内状态或粘性 Session；入口必须支持 SSE 长连接、禁用代理缓冲并允许客户端重连。

## 2. 必填配置

生产后端至少配置：

```dotenv
NODE_ENV=production
DATABASE_URL=postgresql://user:password@postgres:5432/collab
PORT=3000
PUBLIC_ORIGIN=https://collab.example.com
SESSION_COOKIE_SECURE=true
TRUST_PROXY_HOPS=1
SEED=false

BOOTSTRAP_TOKEN=<at-least-32-characters>
IDEMPOTENCY_ENCRYPTION_KEY=<64-hex-or-32-byte-base64>
RATE_LIMIT_HMAC_KEY=<different-64-hex-or-32-byte-base64>
IDEMPOTENCY_REQUIRE_POST=true
ALLOW_PUBLIC_ACCOUNT_REGISTRATION=false
ALLOW_PRIVATE_WEBHOOK_TARGETS=false
LOG_REQUESTS=true
```

约束：

- `IDEMPOTENCY_ENCRYPTION_KEY` 与 `RATE_LIMIT_HMAC_KEY` 必须独立生成，配置相同时启动直接失败；
- 所有 Backend 副本共享上述两个密钥和同一套限流策略；
- `PUBLIC_ORIGIN` 必须是浏览器实际访问的无路径 Origin；HTTPS 必须启用 Secure Cookie；
- `TRUST_PROXY_HOPS` 必须等于实际可信代理跳数，且客户端不能绕过入口直连 Backend；
- 关闭公开注册时必须设置 `BOOTSTRAP_TOKEN`，首个账户创建后服务端拒绝再次 Bootstrap；
- 生产环境禁止 seed，不得部署 `dev-key`。

默认共享限流：

```dotenv
RATE_LIMIT_REGISTRATION_LIMIT=5
RATE_LIMIT_REGISTRATION_WINDOW_SECONDS=3600
RATE_LIMIT_LOGIN_FAILURE_LIMIT=20
RATE_LIMIT_LOGIN_FAILURE_WINDOW_SECONDS=60
RATE_LIMIT_READ_LIMIT=600
RATE_LIMIT_READ_WINDOW_SECONDS=60
RATE_LIMIT_WRITE_LIMIT=120
RATE_LIMIT_WRITE_WINDOW_SECONDS=60
RATE_LIMIT_CLEANUP_INTERVAL_MS=60000
RATE_LIMIT_CLEANUP_BATCH_SIZE=1000
RATE_LIMIT_CLEANUP_RETENTION_SECONDS=300
```

注册按 IP、登录失败按 IP + credential、已鉴权读写按 Principal 计数。计数使用 PostgreSQL 数据库时钟，
表内只保存 HMAC 摘要，不保存原始 IP、Key、Session 或 Principal 标识。入口不得自行覆盖服务端返回的
`Retry-After` 和 `RateLimit-*` 响应头。

## 3. Compose 部署

先生成秘密和本地 HTTP 默认配置，再检查 `.env` 中的 `PUBLIC_ORIGIN` 与 Cookie 设置：

```bash
./scripts/init-compose-env.sh
chmod 600 .env
docker compose config >/dev/null
docker compose build
docker compose up -d postgres --wait
```

先构建候选镜像并完成备份、校验和隔离恢复演练。若迁移会退役旧写路径或收紧约束，必须进入维护窗口：
先从入口摘除旧副本并停止全部旧 Backend 写入，再用候选 Backend 镜像执行显式迁移，最后启动新副本。
单节点 Compose 的安全顺序为：

```bash
docker compose build backend frontend
docker compose stop backend
docker compose run --rm --no-deps backend node dist/database/migrate.js
docker compose up -d backend frontend --wait
```

Backend 正常启动也会执行同一迁移器。迁移通过 PostgreSQL advisory lock 串行化，每个文件在独立事务内执行；
已应用文件缺失、checksum 变化或迁移失败都会 fail closed。不得编辑已发布的 SQL Migration，应新增文件。
只有确认新 Backend 的 `readyz` 为 200 且 migration head/checksum 完整后才能恢复入口流量。旧应用与新数据库不
兼容时，禁止在迁移后重新启动旧镜像；回滚必须停止写入并恢复已验证备份。

空卷发布 smoke 会创建隔离 Compose project，完成后删除容器、镜像和 volume：

```bash
./scripts/compose-smoke.sh
```

它覆盖空卷迁移、一次性 Bootstrap、HttpOnly Cookie Session、同源 API、HTTP/HTTPS 安全头和 hashed asset
缓存，不能替代业务 API、浏览器协作与备份恢复的完整回归。

## 4. 非容器生产启动

生产运行不得使用 `tsx`：

```bash
cd backend
npm ci
npm run build
NODE_ENV=production node dist/main.js
```

进程收到 `SIGTERM`/`SIGINT` 后停止接收连接、关闭 SSE 连接和 Worker，再关闭数据库连接池；进程管理器的
终止宽限应大于 10 秒。镜像入口已经固定为 `node dist/main.js`。

## 5. 健康与流量门禁

```http
GET /api/v1/livez
GET /api/v1/readyz
GET /api/v1/health
```

- `livez` 只表示进程事件循环可响应，不访问数据库；
- `readyz` 在 500ms 总预算内检查数据库、全部 Migration 文件/checksum/head，以及生产必需 Worker 是否至少
  成功运行一次且未过期；任一检查失败返回 `503`；
- `health` 是兼容路径，语义与 `readyz` 相同，不是假健康；
- 入口摘流和滚动发布必须使用 `readyz`，进程重启判定使用 `livez`。

生产必需 Worker 包括 `event_delivery` 与 `document_edit`；启用真实 TestEnv Provider 时还包括
`test_environment`。不要仅凭容器 `running` 状态开放流量。

## 6. Metrics 与日志

Backend 在内部端点导出 Prometheus 指标：

```http
GET /internal/metrics
```

该端点不属于公共 API。仓库 Nginx 对所有 `/internal/*` 明确返回 `404`；Prometheus 必须从受限内部网络直接
抓取 Backend，禁止经公共 Ingress 暴露。结构化日志默认在生产开启，并对 Authorization、Cookie、API Key、
Token、Credential、CSRF、密码、数据库密码和请求 body 做脱敏与有界截断。

指标、告警基线和排障顺序见 [`05_OBSERVABILITY.md`](05_OBSERVABILITY.md)。

## 7. 前端发布

Frontend 产物由 Nginx 同源提供，不需要注入 `VITE_API_BASE_URL`。`index.html` 使用 no-store，带 hash 的
`/assets/*` 使用一年 immutable 缓存；CSP、安全头、SSE 代理与 `/internal/*` 阻断由仓库 Nginx 配置负责。

发布前必须执行：

```bash
npm --prefix frontend ci
npm --prefix frontend test
npm --prefix frontend run build
```

`build` 同时检查 TypeScript、Vite manifest、7 个 lazy route、ELK Web Worker 隔离和 bundle budget。1280
桌面、390 移动端、axe、Modal/Drawer 焦点与 Canvas 可用性门禁见
[`06_FRONTEND_RELEASE.md`](06_FRONTEND_RELEASE.md)。

## 8. TestEnvironment Provider

真实 Docker/PostgreSQL TestEnv 默认关闭。单节点开发可叠加：

```bash
docker compose -f docker-compose.yml -f docker-compose.testenv.yml up -d
```

必须配置 `TEST_ENV_ENCRYPTION_KEY`、`DOCKER_GID` 和受管 internal network。Docker socket 等价于宿主高权限；
正式环境应把 Provider 放到隔离 Worker，不应给普通 API 副本挂载 socket。未配置 Provider 时相关动作统一返回
`501 CAPABILITY_NOT_CONFIGURED`，不得用元数据伪装环境已创建。

## 9. 备份、恢复与回滚

发布前先创建并校验备份；高风险迁移必须完成临时数据库恢复演练：

```bash
DATABASE_URL=postgresql://... ./scripts/backup.sh
./scripts/verify-backup.sh --manifest backups/example.dump.manifest backups/example.dump
DATABASE_URL=postgresql://... ./scripts/restore-drill.sh \
  --manifest backups/example.dump.manifest backups/example.dump
```

完整流程、Manifest v3、23 表一致性检查、v2 恢复兼容、加密与破坏性恢复门禁见
[`03_BACKUP_AND_RECOVERY.md`](03_BACKUP_AND_RECOVERY.md)。

应用回滚顺序：

1. 摘除新版本流量并保留日志、metrics 和失败 migration 信息；
2. 若数据库仍与旧版本向后兼容，恢复旧镜像并等待 `readyz`；
3. 若 Migration 不兼容，停止全部写入，只能从已验证备份恢复到新数据库；
4. 运行 API、浏览器和 Agent Skill smoke 后再开放流量。

仓库没有自动 down migration，禁止在故障现场手工修改 `schema_migrations`。

## 10. 发布检查单

- [ ] 镜像对应明确 Git revision，Backend 使用 `node dist/main.js`；
- [ ] `PUBLIC_ORIGIN`、TLS、Secure Cookie 和可信代理跳数与拓扑一致；
- [ ] Seed/公开注册/私网 Webhook 均按生产策略关闭；
- [ ] 两个独立密钥已进入 Secret Manager，全部副本配置一致；
- [ ] Migration 显式任务通过，`readyz` 的 database/migrations/workers 全为 `ok`；
- [ ] `/internal/metrics` 仅内部可达，公共 `/internal/*` 返回 `404`；
- [ ] OpenAPI、Backend、Frontend、Skill、API E2E 与浏览器门禁通过；
- [ ] Bundle budget、1280/390 和 axe 门禁通过；
- [ ] 备份校验与恢复演练通过，恢复临时库已清理；
- [ ] 结构化日志抽查无 Key、Cookie、Token 或凭证明文。
