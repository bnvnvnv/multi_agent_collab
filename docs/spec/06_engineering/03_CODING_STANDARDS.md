# 编码规范

## 1. 通用原则

- 业务规则集中实现，不散落在 Controller；
- 状态机有单元测试；
- 写操作必须事务；
- 写操作必须 Timeline；
- 创建操作必须支持幂等；
- 错误码必须稳定；
- API 响应统一；
- 不在日志中输出 API Key。

## 2. 后端分层

```text
Controller
 -> Application Service
 -> Domain Service
 -> Repository
 -> Database
```

Controller 只做：

- 参数解析；
- 鉴权上下文传递；
- 调用 service；
- 返回响应。

业务规则在 Domain/Application Service。

## 3. 命名

- 表名：snake_case plural；
- API 字段：camelCase；
- TypeScript 类型：PascalCase；
- 状态：snake_case；
- 错误码：UPPER_SNAKE_CASE。

## 4. 错误处理

统一错误结构：

```json
{
  "code": "VERSION_CONFLICT",
  "message": "版本冲突",
  "details": {}
}
```

## 5. 事务规则

以下操作必须事务：

- 创建需求 + 版本 + 时间线 + 画布节点；
- 更新文档 + 版本 + 时间线；
- 提交 ChangeSet + commit + 状态 + 时间线；
- 提交 TestRun + Issue + 状态 + 时间线；
- 完成任务 + 状态汇总 + 时间线。

## 6. 测试规则

每个模块至少包含：

- happy path；
- permission denied；
- validation error；
- invalid state；
- timeline written；
- idempotency works。

## 7. API 规范

- GET 不产生业务副作用，除了 Context Package 可创建 Snapshot；如果这样做，应明确记录；
- POST 用于命令；
- PATCH 用于普通内容更新；
- DELETE 使用软删除；
- 列表必须分页。

## 8. 前端规范

- 使用类型化 API client；
- 不在组件里拼 URL；
- 复杂业务状态以后端为准；
- 乐观更新只能用于画布位置；
- 版本冲突必须提示；
- 红色节点必须展示失败原因入口。

## 9. 文档规范

每个实现模块需要 README：

- 模块职责；
- API；
- 状态规则；
- 测试说明。
