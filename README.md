# 多 Agent 协作开发系统

面向多 Agent 并行研发的统一事实源和协作图谱。系统将 Requirement、Feature、Design、冻结
Contract Baseline、TaskContract、ChangeSet、可信测试/评审证据、Issue、Timeline 与 Canvas 投影放在
同一条可审计链路中，并向浏览器用户和本地 Agent Skill 提供一致的工作流 API。

设计入口见 [`docs/spec/00_START_HERE.md`](docs/spec/00_START_HERE.md)，当前验证口径见
[`docs/ACCEPTANCE_REPORT.md`](docs/ACCEPTANCE_REPORT.md)。Phase 17 六阶段门禁派生已完成同版本总回归，
并部署到 `https://agents.gamejoy.life`；生产 Migration 044 与 `CANVAS_PROJECTION_VERSION=5` 已验证。
正式环境还须完成 TLS、Secret Manager、监控告警、容量基线和定时灾备等部署前置工作。

## 仓库结构

```text
AGENTS.md            本地 Agent 最高优先级执行规则
backend/             Express + TypeScript + PostgreSQL 后端
frontend/            React + Vite + XYFlow 无限画布
skill/python/        本地 Agent Python 客户端
e2e/                 API 与 Playwright 端到端测试
scripts/             Compose smoke、OpenAPI、备份与恢复工具
docs/spec/           产品、架构、接口、验收和运维规范
```

## 环境要求

- Node.js 22、npm；
- PostgreSQL 16（本地非 root 环境可回退嵌入式 PostgreSQL，但持续开发建议显式提供 URL）；
- Docker 与 Docker Compose（整套部署、Compose smoke 和真实 TestEnv 使用）；
- Python 3.12（Skill 测试）。

## 安全 Compose 启动

Compose 不提供任何秘密默认值，也不会自动加载演示 seed。首次启动：

```bash
./scripts/init-compose-env.sh
docker compose up --build -d --wait
curl --fail http://localhost:5173/api/v1/livez
curl --fail http://localhost:5173/api/v1/readyz
```

`init-compose-env.sh` 生成权限为 `0600` 的 `.env`，其中
`IDEMPOTENCY_ENCRYPTION_KEY` 与 `RATE_LIMIT_HMAC_KEY` 是两个独立的 32 字节密钥。浏览器地址由
`FRONTEND_PORT` 决定，默认是 <http://localhost:5173>。

生产模式关闭公开注册，首个账户使用一次性 Bootstrap 流程创建。API Key 明文只返回一次：

```bash
BOOTSTRAP_TOKEN="$(awk -F= '$1 == "BOOTSTRAP_TOKEN" {print substr($0, index($0, "=") + 1)}' .env)"
FRONTEND_PORT="$(awk -F= '$1 == "FRONTEND_PORT" {print $2}' .env)"
curl --fail-with-body \
  -H 'Content-Type: application/json' \
  -H "X-Bootstrap-Token: ${BOOTSTRAP_TOKEN}" \
  -H "Idempotency-Key: bootstrap-$(openssl rand -hex 12)" \
  --data '{"displayName":"Team Owner"}' \
  "http://localhost:${FRONTEND_PORT:-5173}/api/v1/accounts"
```

将响应中的 `apiKey.rawKey` 立即存入密码管理器，再用它登录浏览器。第二次 Bootstrap 注册会被服务端拒绝。

空卷、首次账户、Cookie Session、同源 API 和静态资源缓存的可重复 smoke：

```bash
./scripts/compose-smoke.sh
```

## 本地开发

使用已有的 PostgreSQL 数据库，明确启用 seed；后端启动会先校验并执行迁移：

```bash
npm --prefix backend ci
npm --prefix frontend ci

export DATABASE_URL='postgresql://collab:collab@127.0.0.1:5432/collab_dev'
export IDEMPOTENCY_ENCRYPTION_KEY="$(openssl rand -hex 32)"
export RATE_LIMIT_HMAC_KEY="$(openssl rand -hex 32)"
export SEED=true
npm --prefix backend run dev
```

另一个终端启动前端；开发服务器将同源 `/api` 代理到 `http://localhost:3000`：

```bash
npm --prefix frontend run dev
```

仅当 `SEED=true` 且库中没有 `demo-owner` 时，才会创建以下纯开发数据：

```text
Account: demo-owner
Project: coupon-demo
Repository: order-service
API Key: dev-key
Agent: local-dev-agent
```

`dev-key` 和演示数据不得用于共享或生产环境。默认 `SEED=false`，生产配置会拒绝 `SEED=true`。

## 验证命令

```bash
npm --prefix backend run typecheck
npm --prefix backend test
npm run check:docs
npm run check:openapi
npm --prefix frontend test
npm --prefix frontend run build       # typecheck + Vite build + bundle budget
npm --prefix e2e run typecheck
npm --prefix e2e test                  # API E2E
python3 -m unittest discover -s skill/python/tests -v
```

Playwright 会重建专用 `collab_browser` 数据库，必须串行运行且不能指向业务库：

```bash
TEST_DATABASE_URL='postgresql://collab:collab@127.0.0.1:5432/collab_test' \
  npm --prefix e2e run test:browser
```

## 生产运行

后端生产产物必须先编译，再由 Node 直接执行；不要在生产使用 `tsx`：

```bash
npm --prefix backend ci
npm --prefix backend run build
NODE_ENV=production node backend/dist/main.js
```

仓库后端镜像已经使用 `node dist/main.js`。完整环境变量、迁移、代理和回滚要求见
[`01_DEPLOYMENT_GUIDE.md`](docs/spec/08_operations/01_DEPLOYMENT_GUIDE.md)。

## 运维入口

- [部署指南](docs/spec/08_operations/01_DEPLOYMENT_GUIDE.md)
- [备份与恢复](docs/spec/08_operations/03_BACKUP_AND_RECOVERY.md)
- [可观测性与告警](docs/spec/08_operations/05_OBSERVABILITY.md)
- [前端发布门禁](docs/spec/08_operations/06_FRONTEND_RELEASE.md)
- [脚本说明](scripts/README.md)
- [Agent Skill 协议](docs/spec/05_agent_skill/SKILL.md)
