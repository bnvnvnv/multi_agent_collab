# 多 Agent 协作开发系统（Multi-Agent Collab System）

面向多 Agent 并行研发的协作平台：统一事实源 + 研发协作图谱 + 无限画布。
完整设计文档见 `docs/spec/`（从 `docs/spec/00_START_HERE.md` 开始）。

## 仓库结构

```text
AGENTS.md            本地 Agent 最高优先级执行规则
docs/spec/           完整设计文档包（v0.3，一次交付完整端到端系统）
backend/             后端（TypeScript + Express + PostgreSQL）
frontend/            前端（Vite + React + React Flow）
skill/               本地 Agent Skill（Python 客户端）
e2e/                 端到端验收测试
docker-compose.yml   PostgreSQL 与整套系统的容器编排
```

## 快速开始（本地开发）

```bash
# 1. 后端（首次运行自动下载嵌入式 PostgreSQL，无需 Docker）
cd backend
npm install
npm run dev          # 启动 http://localhost:3000/api/v1（自动迁移 + seed）

# 2. 前端
cd frontend
npm install
npm run dev          # http://localhost:5173

# 3. 测试
cd backend && npm test
cd e2e && npm test
```

团队部署使用 `docker compose up -d`（详见 `docs/spec/08_operations/01_DEPLOYMENT_GUIDE.md`）。

## 本地测试账号（seed 自动创建）

```text
Account: demo-owner   Project: coupon-demo   Repository: order-service
API Key: dev-key      Agent: local-dev-agent
```

## 给本地 Agent

请先阅读 `AGENTS.md` 和 `docs/spec/00_START_HERE.md`，Skill 使用说明见 `docs/spec/05_agent_skill/SKILL.md`，客户端实现在 `skill/python/`。
