# CI/CD 与质量门禁

> 版本：v0.3

## 1. CI 目标

每次提交必须检查：

- 编译；
- lint；
- 单元测试；
- API 测试；
- 数据库迁移；
- OpenAPI 校验；
- E2E 核心场景。

## 2. 推荐流水线

```text
checkout
 -> install dependencies
 -> lint
 -> typecheck
 -> unit tests
 -> database migration test
 -> api integration tests
 -> frontend build
 -> e2e smoke tests
 -> artifact upload
```

## 3. 质量门禁

### P0 门禁

必须通过：

- 后端类型检查；
- 前端类型检查；
- 单元测试；
- 核心 API 测试；
- 数据库迁移测试；
- 安全扫描基本项；
- 无 API Key 泄漏。

### P1 门禁

必须通过：

- E2E 场景；
- 画布渲染 smoke；
- 状态机测试覆盖；
- 权限测试。

## 4. 覆盖率

正式交付要求：

- 后端核心领域服务 > 80%；
- 状态机 > 90%；
- API 集成测试覆盖 P0 接口；
- 前端组件不强求高覆盖，但关键渲染和交互要有测试。

## 5. OpenAPI 校验

CI 应检查：

- OpenAPI 文件语法；
- 实现路由和 OpenAPI 是否匹配；
- 请求/响应 schema 是否基本一致。

## 6. 数据库迁移测试

CI 执行：

```text
create empty database
run migrations
run seed
run tests
drop database
```

## 7. E2E Smoke

最小 smoke：

1. 创建项目；
2. 创建需求；
3. 创建功能点；
4. 创建设计；
5. 创建 Contract 并冻结；
6. 创建任务；
7. 领取任务；
8. 提交 ChangeSet；
9. 提交 TestRun passed；
10. 提交 Review approved；
11. Complete task 成功。

## 8. 发布策略

本地一键部署为基线能力。以下项为正式交付要求，不作为后续迭代项：

- staging；
- production；
- migration before deploy；
- health check；
- rollback。
