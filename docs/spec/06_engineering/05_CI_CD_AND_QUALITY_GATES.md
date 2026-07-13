# CI/CD 与质量门禁

> 版本：v0.4
>
> 实现基线：Phase 17

## 1. 目标与边界

`.github/workflows/ci.yml` 是合并和发布资格的事实源。一次提交只有在全部八个 Job 通过后才具备合并或晋级资格。代码或产品缺陷不能靠重跑改变质量结论，修复必须产生新提交；只有可证明的基础设施瞬时故障可按 8.1 节重跑同一 SHA。

当前工作流负责持续集成和发布资格判定，不直接部署 staging 或 production。部署系统必须消费已经通过本工作流的同一 commit SHA 和构建制品，不能在晋级时从其他源码重新构建。

工作流在以下事件触发：

- `pull_request`：验证所有拟合并变更；
- `push` 到 `main`：验证主分支发布候选；
- `workflow_dispatch`：运维诊断或发布前复核。

工作流只授予 `contents: read`，并以 `ci-${{ github.workflow }}-${{ github.ref }}` 为并发组。相同引用的新运行会取消旧运行，避免过期结果占用执行器或被误用于发布。

## 2. 发布门禁矩阵

| Required check | 运行环境 | 精确命令 | 阻断条件 |
| --- | --- | --- | --- |
| `backend` | Node.js 22 + PostgreSQL 16 | `npm ci`、`npm run typecheck`、`npm test`（目录 `backend`） | 依赖安装、类型检查或任一后端测试失败 |
| `openapi` | Node.js 22 | 根目录 `npm run check:docs`，后端 `npm ci`，根目录 `npm run check:openapi` | 文档 manifest/checksum 漂移；运行时路由、OpenAPI path、`operationId` 不一一对应；或计数不是 `runtime=168, documented=168, operationIds=168` |
| `frontend` | Node.js 22 | `npm ci`、`npm test`、`npm run typecheck`、`npm run build`（目录 `frontend`） | 单测、类型检查、Vite 构建或 bundle budget 失败 |
| `api-e2e` | Node.js 22 + PostgreSQL 16 | 后端和 E2E 分别 `npm ci`，E2E 目录执行 `npm run typecheck`、`npm test` | E2E harness 类型错误或任一 API 集成场景失败 |
| `browser` | Node.js 22 + PostgreSQL 16 + Chromium | 三个工作区分别 `npm ci`，`npx playwright install --with-deps chromium`，`npm run test:browser -- --workers=1` | 任一浏览器流程、响应式 UI 或 axe serious/critical 门禁失败 |
| `skill` | Python 3.12 | `python -m pip install pytest`、`python -m pytest tests -q`（目录 `skill/python`） | Skill 离线协议或客户端测试失败 |
| `backup-restore` | Node.js 22 + PostgreSQL 16 | 后端 `npm ci`、`npm run migrate`、`npm run seed`、`bash scripts/test-backup-restore.sh` | 迁移、种子、备份校验、恢复演练、篡改检测或破坏性操作保护失败 |
| `compose-smoke` | Docker + Docker Compose | `bash scripts/compose-smoke.sh` | 生产镜像构建、空卷迁移、Bootstrap、Cookie Session、同源代理、安全头或缓存策略失败 |

所有 Job 都设置超时，防止数据库、浏览器或子进程失联后无限占用执行器。

## 3. OpenAPI 固定基线

`openapi` Job 先执行 `npm run check:docs`，保证仓库根 `AGENTS.md`、`docs/spec/` 文件清单、
`manifest.json` 和 `DOCS_CHECKSUMS.sha256` 一致；元数据需要更新时运行
`npm run check:docs -- --write`，禁止手工维护派生清单。随后安装后端依赖，因为
`scripts/check-openapi-routes.mjs` 使用后端安装的 TypeScript parser。OpenAPI 检查必须同时满足：

1. 所有公开运行时路由都有 OpenAPI operation；
2. OpenAPI 没有已失效的路由；
3. 每个 operation 都有唯一 `operationId`；
4. 输出精确包含：

```text
OpenAPI route coverage passed: runtime=168, documented=168, operationIds=168
```

前三项保证双向一致，固定计数额外防止“同时删除实现和文档”绕过门禁。任何有意增删路由的变更必须同步更新实现、OpenAPI、工作流固定值和本文件中的批准基线。

## 4. 数据库隔离

每个数据库 Job 运行在独立 GitHub Actions 虚拟机，并拥有自己的 PostgreSQL 16 service container。虽然映射端口都为 `5432`，不同 Job 之间不存在端口或数据共享。

| Job | 数据库变量 | 隔离数据库 | 生命周期 |
| --- | --- | --- | --- |
| `backend` | `TEST_DATABASE_URL` | `collab_backend_ci` | 后端测试装置负责重建、迁移和 seed |
| `api-e2e` | `E2E_DATABASE_URL` | `collab_e2e_ci` | E2E harness 负责重建、迁移和 seed |
| `browser` | `TEST_DATABASE_URL` 指向维护库，`BROWSER_DATABASE_NAME=collab_browser_ci` | `collab_browser_ci` | Playwright global setup 负责重建并启动后端和 Vite |
| `backup-restore` | 迁移/seed 使用 `DATABASE_URL`；演练使用 `POSTGRES_CONTAINER` | fixture 为 `collab_backup_fixture`，恢复目标使用随机安全库名 | 脚本在容器内执行 `pg_dump`/`pg_restore` 并在退出时清理恢复库 |

Service health check 始终探测维护库 `postgres`。测试库名不得使用 `postgres`、`template0` 或 `template1`；浏览器库名必须保留 `collab_browser` 前缀。

备份恢复步骤故意不继承 `DATABASE_URL`，通过 `${{ job.services.postgres.id }}` 进入 service container，确保使用与 PostgreSQL 16 镜像一致的客户端工具。该演练验证备份可读、数据链与图关系非空、恢复可执行、归档篡改可检测，以及 live/system/已存在数据库的保护规则。

## 5. 前端与浏览器质量

`frontend` 依次执行测试、独立类型检查和构建。`frontend/package.json` 的 `build` 已串联 `npm run budget`，因此预算超限与编译失败具有相同的阻断级别，不能通过跳过独立步骤绕过。

`browser` 串行执行全部 `*.pw.spec.ts`，当前共 4 个 spec 文件、5 个测试：

- `collaboration.pw.spec.ts`；
- `planning.pw.spec.ts`；
- `canvas-scale.pw.spec.ts`；
- `ui-quality.pw.spec.ts`（严格前序派生和桌面/移动质量 2 个测试）。

`--workers=1` 与 Playwright 配置共同保证共享浏览器数据库上的确定性。UI 质量场景覆盖严格六阶段派生、
原节点返工、desktop/mobile viewport、横向溢出、键盘焦点、画布/抽屉布局及 axe serious/critical 违规；
Chromium 及系统依赖通过 Playwright 官方安装命令准备。

## 6. 依赖缓存与制品

Node.js Job 统一使用 `actions/setup-node@v4` 的 npm cache，并以实际使用的 `package-lock.json` 为 cache dependency path。安装仍必须执行 `npm ci`，缓存只复用下载内容，不能替代 lockfile 校验或创建可变的 `node_modules` 快照。

Python Job 使用 Python 3.12，并缓存 pip 下载目录；测试环境仍在每次运行时显式安装 pytest。

| 制品 | 产生条件 | 内容 | 保留时间 |
| --- | --- | --- | --- |
| `frontend-dist` | `frontend` 成功 | `frontend/dist`，已通过类型、测试、构建和预算门禁 | 7 天 |
| `browser-diagnostics` | `browser` 总是尝试上传 | Playwright HTML report，以及失败时的 trace、截图、视频等 test results | 14 天 |

浏览器失败制品只用于诊断，不能作为跳过失败门禁的批准证据。发布系统只能使用成功运行产生的 `frontend-dist`，并必须校验其来源 commit SHA。

## 7. 分支保护

`main` 的 branch protection/ruleset 必须将以下检查全部设为 required：

```text
backend
openapi
frontend
api-e2e
browser
skill
backup-restore
compose-smoke
```

要求分支在合并前与最新 `main` 同步，并禁止普通维护者绕过 required checks。紧急 break-glass 权限仅限仓库管理员，使用后必须保留审计记录、关联事故 Issue，并立即在新提交上补跑全部门禁。

GitHub 的 secret scanning、push protection、依赖更新与最小权限设置属于仓库平台策略，应与上述 checks 同时启用；它们不是本工作流中不存在的伪 Job，也不能用一次人工检查替代。

## 8. 失败、晋级与回滚

### 8.1 失败处理

- 任一 required check 失败或取消：禁止合并、打发布标签或晋级；
- 产品或代码缺陷：修复后提交新 SHA，完整重跑八个门禁；
- 可证明的 GitHub/网络瞬时故障：允许重跑同一 SHA，但必须在发布记录中注明原因；
- 不允许通过删除测试、缩小 OpenAPI 基线或提高 bundle budget 来掩盖回归，除非变更本身经过评审并说明业务取舍。

### 8.2 发布晋级

1. PR 的八个门禁全部通过并按分支保护合并；
2. `main` 上同一 SHA 的八个门禁再次通过，形成发布候选；
3. staging 部署该 SHA 对应的不可变制品；不兼容迁移先摘除旧写副本，再执行迁移、health/readiness 与核心 smoke；
4. production 晋级需要人工批准、可验证备份、迁移计划和回滚责任人；
5. production 部署后再次执行 health/readiness 与核心 smoke，结果写入发布记录。

### 8.3 回滚规则

- 应用回滚使用最近一个已通过全部门禁的不可变制品，不从工作区临时重建；
- 数据库变更优先采用向前修复。只有确认无法向前修复、备份已校验且恢复演练成功时，才允许在维护窗口执行破坏性恢复；
- 迁移或部署 health check 失败时立即停止流量切换；已切换流量则回退应用版本并按数据兼容性决策执行恢复；
- `backup-restore` CI 证明恢复工具链和保护逻辑可工作，不等同于 production 备份已经存在。每次正式发布仍需记录备份位置、校验值、恢复点和演练证据。

## 9. 门禁变更规则

修改 Job 名称、命令、数据库变量、OpenAPI 固定计数、预算阈值或制品路径时，必须在同一 PR 同步更新本文件与 branch protection。任何规范中声称“必须通过”的检查都必须能映射到实际命令或 GitHub 平台策略，禁止保留无法执行或无法审计的门禁描述。
