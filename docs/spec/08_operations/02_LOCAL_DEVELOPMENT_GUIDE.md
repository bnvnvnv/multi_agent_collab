# 本地开发指南

## 1. 准备

需要：

- Node.js 或后端对应语言运行时；
- PostgreSQL；
- Docker；
- Git；
- 浏览器。

## 2. 推荐启动

```text
cp .env.example .env
docker compose up -d postgres
backend migrate
backend seed
backend dev
frontend dev
```

## 3. 本地测试账号

seed 应创建：

```text
Account: demo-owner
Project: coupon-demo
Repository: order-service
API Key: dev-key
Agent: local-dev-agent
```

## 4. 本地 Agent 调用

配置：

```json
{
  "baseUrl": "http://localhost:3000/api/v1",
  "apiKey": "dev-key",
  "agentName": "local-dev-agent",
  "agentRole": "developer"
}
```

## 5. 常用命令

```text
backend test
backend test:integration
frontend test
e2e test
db reset
db migrate
```

## 6. 调试建议

- 先运行 API 测试校验后端；
- 再接前端画布；
- 最后接 Agent Skill；
- 出现状态不一致时先查 Timeline；
- 出现权限问题先查 AuditLog；
- 出现任务无法完成时调用 next-actions。

## 7. 常见问题

### 任务无法完成

检查：

- ChangeSet 是否存在；
- required TestRun 是否 passed；
- Review 是否 approved；
- Issue 是否关闭；
- Context 是否 stale。

### 画布颜色不对

检查：

- 业务对象状态；
- CanvasNode visual_status；
- 状态聚合事件是否执行。

### Agent 提交失败

检查：

- API Key scope；
- task lease；
- contextSnapshotId；
- task status。
