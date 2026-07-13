# 安全与权限模型

版本：v0.2

> 本文档是权限体系的主规范（canonical）。`11_AGENT_IDENTITY_PERMISSION_DESIGN.md` 是本模型的细化实现文档，权限判定链与鉴权规则以本文档为准。

## 1. 身份结构

```text
Account
  -> APIKey
  -> AgentIdentity
```

操作者（actor）由三元组唯一标识：`account_id + api_key_id + agent_identity_id`。

- 所有业务字段（claimed_by、updatedBy、created_by 等）只存 ID 引用，不存 key 明文；
- API 响应返回解析后的展示身份（账户名、Agent 名、Key 备注名），永不返回裸 key。

## 2. API Key 安全规则

- Key 只在创建时展示一次；
- 服务端只保存哈希；
- Key 可以设置过期时间；
- Key 可以禁用；
- Key 可以配置 scope；
- Key 调用必须写审计日志；
- Key 不应出现在普通日志中。

## 3. 请求头

```http
Authorization: Bearer <API_KEY>
X-Agent-Name: local-dev-agent
X-Agent-Role: developer
X-Agent-Version: 0.1.0
X-Request-Id: <uuid>
Idempotency-Key: <uuid>
```

传输规则：

- API Key 只允许通过 `Authorization: Bearer <API_KEY>` 头传输；
- 禁止将 API Key 放入 URL 查询串、请求体或日志；
- `X-API-Key` 头已废弃，服务端不再受理；
- SSE 订阅同样使用 Authorization 头；浏览器端场景见第 6 节 stream token 机制。

## 4. 权限 Scope

| Scope | 说明 |
|---|---|
| project:read | 读取项目 |
| project:write | 修改项目 |
| repository:read | 读取仓库 |
| repository:write | 修改仓库 |
| requirement:read | 读取需求 |
| requirement:write | 创建/修改需求 |
| feature:read | 读取功能点 |
| feature:write | 创建/修改功能点 |
| design:read | 读取设计 |
| design:write | 创建/修改设计 |
| contract:read | 读取契约 |
| contract:write | 创建/修改契约 |
| contract:freeze | 冻结契约 |
| task:read | 读取任务 |
| task:write | 创建/修改任务 |
| task:claim | 领取任务 |
| changeset:write | 提交 ChangeSet |
| test:write | 提交测试 |
| review:write | 提交评审 |
| issue:write | 修改 Issue |
| canvas:read | 读取画布 |
| canvas:write | 修改画布 |
| admin | 管理权限 |

命名规则：

- Scope 与权限统一采用 `resource:action` 细粒度命名法（如 `task:claim`、`contract:freeze`、`issue:verify`）；
- `resource:write` 是粗粒度别名，等价于 `resource:create` + `resource:update`；
- 特殊动作（claim、freeze、submit、approve、verify 等）不包含在 `write` 别名内，须单独授权；
- Key scope 只是 Agent 能力的上限，不代表最终授权结果（见第 5 节判定链）。

## 5. 权限判定链

权限判定由三层组成，逐层收窄、取交集，任何一层拒绝即整体拒绝：

| 层 | 判定对象 | 粒度 | 说明 |
|---|---|---|---|
| ① API Key scope | APIKey | 粗粒度（write=create+update 别名） | 能力上限：该 Key 最多能做什么 |
| ② ProjectMember 项目角色 | Account 在项目内的角色 | 项目级 | 项目内授权：该账户在此项目内被允许做什么 |
| ③ AgentRole 业务规则 | AgentIdentity 的角色 | 细粒度 `resource:action` + 动态规则 | 业务规则：如"ChangeSet 提交者不得评审包含该证据的 Task development Revision，也不得自测"（细化定义见 11 号文档） |

完整判断流程（在原 7 步流程基础上，将 AgentRole 检查纳入为第 6 步）：

```text
1. 验证 API Key 是否有效
2. 获取 Account
3. 获取 ProjectMember
4. 校验 Key scope                      ← 第 ① 层：能力上限
5. 校验项目权限（ProjectMember 角色）    ← 第 ② 层：项目内授权
6. 校验 AgentRole 细粒度权限与动态业务规则 ← 第 ③ 层：业务规则
7. 校验对象状态是否允许操作
8. 校验操作是否符合工作流
```

## 6. SSE 订阅鉴权与 stream token

SSE 事件订阅的鉴权规则：

- **Agent 端**：与普通 API 一致，通过 `Authorization: Bearer <API_KEY>` 头订阅 SSE，禁止 `?api_key=` 查询串；
- **浏览器端**：EventSource 不支持自定义请求头，采用一次性短时 stream token：

```text
1. 浏览器先以正常鉴权调用 POST /api/v1/events/stream-token
2. 服务端签发一次性、短时效的 stream token（建议有效期 <= 60 秒，单次消费）
3. 浏览器以该 token 建立 SSE 连接：GET /api/v1/events/stream?stream_token=<token>
4. token 权限与签发它的身份绑定，仅可用于订阅事件，不能调用其他 API
5. token 使用一次后立即作废，过期未用自动失效
```

stream token 不是 API Key，泄露后的影响窗口极小；服务端仍须对 stream token 做审计关联（记录签发它的 actor 三元组）。

## 7. 项目角色

| 角色 | 权限 |
|---|---|
| owner | 全部权限 |
| maintainer | 管理需求、设计、任务、评审 |
| developer | 领取任务、提交 ChangeSet |
| tester | 创建测试用例和测试结果 |
| reviewer | 提交评审 |
| viewer | 只读 |

## 8. 敏感数据

敏感数据包括：

- Git 仓库地址；
- 业务需求；
- 数据库表结构；
- 接口参数；
- 测试数据；
- 日志；
- API Key。

处理要求：

- 日志脱敏；
- HTTPS；
- 最小权限；
- 密钥加密；
- 审计；
- 备份加密。

## 9. 防滥用规则

- 创建类接口必须支持幂等；
- 对 API Key 设置限流；
- 对批量查询设置分页；
- 禁止返回 Key 原文；
- 禁止跨项目读取；
- 禁止 Agent 直接修改 done 状态；
- 禁止冻结契约后直接 PATCH 内容。

## 10. 审计日志字段

```json
{
  "id": "audit_001",
  "projectId": "project_001",
  "accountId": "acct_001",
  "apiKeyId": "key_001",
  "agentId": "agent_001",
  "action": "task.claim",
  "targetType": "task",
  "targetId": "task_001",
  "ip": "127.0.0.1",
  "userAgent": "local-agent/0.1",
  "requestId": "req_xxx",
  "success": true,
  "createdAt": "2026-06-29T10:00:00Z"
}
```
