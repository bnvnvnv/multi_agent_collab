# 部署指南

## 1. 本地部署

推荐使用 Docker Compose。

组件：

```text
postgres
backend
frontend
```

可选：

```text
redis
object-storage
```

## 2. 环境变量

后端：

```text
DATABASE_URL=postgres://user:pass@postgres:5432/collab
JWT_SECRET=replace
API_KEY_PEPPER=replace
PORT=3000
```

前端：

```text
VITE_API_BASE_URL=http://localhost:3000/api/v1
```

## 3. 启动流程

```text
docker compose up -d postgres
backend run migrations
backend seed
docker compose up -d backend frontend
```

## 4. 健康检查

```http
GET /health
```

返回：

```json
{
  "status": "ok"
}
```

## 5. 数据库迁移

要求：

- migration 可重复执行；
- migration 失败时不破坏已有数据；
- 生产迁移前备份。

## 6. 部署检查

- [ ] 环境变量配置；
- [ ] 数据库连接正常；
- [ ] API Key pepper 配置；
- [ ] 前端 API 地址正确；
- [ ] health check 正常；
- [ ] API 测试通过；
- [ ] 日志无 Key 明文。

## 7. 回滚

回滚流程：

1. 停止新版本；
2. 恢复旧镜像；
3. 如果执行了破坏性 migration，需要恢复数据库备份。

## 8. 生产建议

- 使用 HTTPS；
- 后端多副本；
- 数据库定期备份；
- 日志集中化；
- API Key 限流；
- 开启审计。
