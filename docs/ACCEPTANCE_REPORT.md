# 当前工程验收报告

版本：Phase 17 六阶段门禁派生改造<br>
状态：Phase 17 六阶段改造已通过同版本全量复验并部署生产<br>
更新日期：2026-07-13

## 结论

- [x] 通过
- [ ] 有条件通过
- [ ] 不通过

Phase 0-5 的安全、事实源、证据链、协作和发布硬化结果仍是历史通过基线。Phase 17 已把主流程纠正为
“需求分析 -> 需求设计 -> 任务拆分 -> N *（代码编写 -> 测试 -> 验收）”，并以当前有效前序批准严格控制
下游首次派生。Backend、Frontend、OpenAPI、API E2E、Browser、Skill、文档、041 -> 044 存量升级、加密
备份恢复和生产健康检查均在 2026-07-13 完成；生产 `https://agents.gamejoy.life` 已运行 projection v5。

## 当前拓扑变更

- 每个 Requirement 恰好一个需求分析、一个需求设计和一个任务拆分节点，前三阶段严格一对一；
- Feature 是需求设计 Revision 的版本化结构化产物，只在详情内展示，不生成主画布节点；
- 任务拆分批准后，每个真实 Task 派生一条开发、测试、验收分支，三个节点与同一 Task 严格一对一；
- N 个 Task 完整派生后，单需求可见节点数为 `3 + 3N`，`workflow_next` 边数为 `2 + 3N`；
- 每个 Task 只有一个测试节点，节点内可以聚合多个 TestCase/TestRun；用例、Review、Issue、打回和 assignment
  不生成主流程节点；
- 下游首次出现必须等待前序 `effectiveStatus=approved && isCurrent=true`。已合法派生节点在上游 stale 后
  保留身份和坐标，审核生命周期仍保持四态，并叠加 `blocked/context_stale` qualifier；
- 六类节点的产品审核状态统一为 `available/pending_review/approved/changes_requested`；`available` 表示
  画布节点“待领取”，不同于内部 Task/evidence 的 canonical `ready`；Agent busy 与审核状态正交，打回后
  由新 Agent 在原节点继续完成；
- 需求前三阶段 Drawer 指向真实 Requirement；开发、测试、验收 Drawer 指向真实 Task，禁止 Feature 或任意
  首个 Task 代理阶段；
- Acceptance 逐 Task 重算完整 Completion Gate，Task done、历史回执或已加载分页子集都不能替代；
- `canvas_nodes.position_locked` 区分自动与用户坐标：未锁定节点随新增 Task 分支自动重排并保持根链居中，
  多 Requirement 根节点强制稳定泳道间距；PATCH/保存布局后锁定，常规投影刷新保留锁定坐标；
- 鼠标和 Enter/Space 复用节点激活语义并保持完整 Task 分支；工作项分页显示准确 X/Y，支持加载更多/重试
  且局部分页不参与 Gate；当前 `CANVAS_PROJECTION_VERSION=5`；
- 下文标记为“历史”的测试与生产数字不得作为当前六阶段拓扑的验收证据。

### 本轮复验门禁

- [x] Backend typecheck 与 53 files / 377 tests 已通过，覆盖阶段门禁、不可变 Revision、stale 保留、Issue
  精确归属和完成 Gate；
- [x] Frontend typecheck、29 files / 171 tests、production build 与 bundle budget 已通过；
- [x] OpenAPI runtime/documented/operationIds 为 168/168/168，API E2E 9/9、Python Skill 126/126 已通过；
- [x] 文档 manifest 79 files、checksum 80/80 已通过确定性元数据门禁；
- [x] Browser 5/5；1280px/390px 截图、动画、reduced-motion、axe 和可读 Fit View 均通过；
- [x] Migration 新库与真实 041 存量恢复库升级、v3/23 表备份恢复、生产健康检查和 v5 重物化通过；
- [x] Backend、Frontend、API E2E、Browser、Skill、OpenAPI、文档和灾备门禁完成最终总回归。

## 阶段状态

| 阶段 | 状态 | 发布门禁 |
|---|---|---|
| Phase 0 安全止血 | 通过 | 项目事件隔离、身份 Header 不可赋权、最小 Key、真实健康检查、模拟能力 fail-closed |
| Phase 1 可信底座 | 通过 | 可信 Principal/RBAC、Human Session、审计、并发幂等、可靠事件、OpenAPI 146/146 |
| Phase 2 工作流证据 | 通过 | 不可变 Revision、Review Round、Contract Baseline、集中 Gate |
| Phase 3 外部证据 | 通过 | Git Verifier、可信 Runner、真实 TestEnv、Issue 验证闭环 |
| Phase 4 产品闭环 | 通过 | 完整 Web 工作台、图谱投影、聚合 Drawer、软锁、草稿恢复和三方合并 |
| Phase 5 发布硬化 | 通过 | 安全启动、HA/限流、可观测性、搜索/图谱规模、前端发布、灾备与 CI 总回归 |

## Phase 0 验收

### 已实现

1. SSE stream token 强制绑定项目，连接、补偿窗口、Presence 和 Webhook 均按项目精确过滤。
2. 未注册 `X-Agent-Name` 默认拒绝；`X-Agent-Role` 不再创建身份或改变数据库角色。
3. 自评默认隔离粒度由 `agent` 收紧为 `api_key`，存量项目同步迁移。
4. 生产注册初始 Key 不再使用全局 `*`；新 Key 必须显式 scopes 和未来过期时间。仅显式开发 seed
   保留不安全的 `dev-key`，生产配置禁止启用 seed。
5. `/livez` 与 `/readyz` 分离；兼容 `/health` 使用真实数据库 readiness。
6. 未配置真实 TestEnv Provider 时，领取、凭证、快照应用、回收和复现统一返回
   `501 CAPABILITY_NOT_CONFIGURED`，不再修改元数据伪装成功。
7. 测试数据库支持 `TEST_DATABASE_URL`，嵌入式 PostgreSQL 按操作系统和架构选择二进制；
   E2E 子进程不再使用 `shell:true` 或 `tsx -e`，数据库地址不再硬编码。

### 自动化证据

| 验证 | 结果 |
|---|---|
| Backend typecheck | 通过 |
| Backend 模块/API 测试 | 24 files / 134 tests 通过 |
| API E2E | 9 files / 9 scenarios 通过 |
| Frontend typecheck/build | 通过 |
| SSE 跨项目与跨项目 Last-Event-ID 对抗测试 | 通过 |
| TestEnv missing/unsupported provider 对抗测试 | 通过 |
| API Key 身份伪造与危险默认值测试 | 通过 |

### 故障注入

在后端连接 PostgreSQL 的运行状态下暂停数据库：

```text
GET /api/v1/readyz -> 503，0.504s
GET /api/v1/livez  -> 200，0.002s
恢复 PostgreSQL 后 /readyz -> 200
```

## Phase 1 验收

### 已实现

1. `api_keys.bound_agent_id` 成为 Agent Principal 唯一来源；Agent Identity、项目 Agent Role 和
   developer/reviewer/tester/architect/coordinator 能力矩阵由服务端强制执行。
2. 浏览器使用短期 HttpOnly Session Cookie；API Key 只在登录交换请求中出现，不进入
   Zustand/localStorage。所有会话写请求必须通过双提交 CSRF 校验，登出在服务端撤销会话。
3. 业务写操作在同一事务内写 Timeline、append-only Audit 和 Outbox；401/403 也写独立审计。
4. 生产 POST 强制 `Idempotency-Key`，advisory lock 保证并发同键只执行一次；一次性秘密只在
   有限窗口内加密恢复，过期后不重复创建资源。
5. SSE 使用持久化单次 token、项目单调序号和数据库回放；Webhook 逐订阅投递，具备 HMAC、
   SSRF 防护、指数重试、重启恢复和 DLQ。
6. OpenAPI 与 Express 运行时路由建立自动门禁，静态字符串路由、重复 path/operationId、缺失和
   过期 operation 均会使检查失败。

### 自动化证据

| 验证 | 结果 |
|---|---|
| Backend typecheck | 通过 |
| Backend 全量模块/API 测试 | 27 files / 159 tests 通过 |
| Human Session 专项 | 21 tests 通过 |
| API E2E | 9 files / 9 scenarios 通过 |
| Frontend typecheck/build | 通过 |
| OpenAPI 运行时覆盖门禁 | 146 runtime / 146 documented / 146 operationIds 通过 |
| OpenAPI YAML 结构解析 | 117 paths / 156 schemas 通过 |
| 并发幂等对抗测试 | 100 并发只产生一次业务写、Timeline 和 Audit |
| 可靠事件专项 | 12 tests 通过 |

## Phase 2 验收

### 已实现

1. Requirement/Feature/Design/Contract/Task Revision 由数据库生成 SHA-256 内容哈希，数据库
   直接拒绝 UPDATE、DELETE 和 TRUNCATE；Design/Contract/Task 快照补齐业务字段与关联事实。
2. 所有评审通过 `ReviewRound` 绑定明确 Revision 和提交人；comment 不闭轮，终结结论与目标状态
   在同一事务提交。四条 direct approve 路由和 Design 级联批准 Contract 已删除。
3. Contract freeze 不再污染内容版本；每次冻结生成绑定 Revision/hash 的不可变 Baseline，旧
   Baseline 仅允许 `active -> superseded`。Task 只能引用当前冻结 Baseline，不再接受裸版本整数。
4. Task claim/completion Gate 集中到一个服务实现；TaskContract 完整性由 Requirement split Revision
   统一裁决，split 当前批准原子释放 Task 到 ready；Gate API、claimable、工作池、next-actions、
   直连 claim 和 complete 使用同一裁决结果。
5. ChangeSet 提交只生成 Task development 的代码/Git/CI 证据，不创建独立评审轮次；Task development
   ReviewRound 是唯一代码审核。Context Snapshot 固定 Contract Baseline id、Revision id、Revision number
   和 content hash，变更请求不能通过 refresh context 绕过未冻结契约。
6. Change Request implement 自动为受影响 Design/Contract 的新 Revision 开启重新评审轮次。

### 自动化证据

| 验证 | 结果 |
|---|---|
| Backend typecheck | 通过 |
| Backend 全量模块/API 测试 | 29 files / 166 tests 通过 |
| Revision/ReviewRound/Baseline 数据约束专项 | 3 tests 通过，含 014 存量迁移 |
| Review Round/Contract Baseline 业务专项 | 4 files / 23 tests 通过 |
| 集中 Gate 跨入口一致性专项 | 2 tests 通过 |
| API E2E | 9 files / 9 scenarios 通过 |
| Frontend typecheck/build | 通过 |
| Python Skill 离线测试 | 58 tests 通过 |
| OpenAPI 运行时覆盖门禁 | 144 runtime / 144 documented / 144 operationIds 通过 |
| OpenAPI YAML 结构解析 | 115 paths / 188 schemas 通过 |

## Phase 3 验收

### 已实现

1. ChangeSet 不再接受客户端自报 `commits`、`changedFiles`、`ciStatus` 或 Pull Request 事实；Git
   Verifier 从受信 Repository 配置拉取 ref，验证 branch、HEAD、base 祖先关系，并由服务端派生
   tree、diff hash、changed files 和 commit metadata。HTTPS 使用精确 allowlist，本地仓库只允许
   测试开关下的受限根目录，执行不经过 shell、checkout、hook、submodule 或 LFS。
2. 每个 ChangeSet 必须一对一绑定 `verified` GitVerification；存量记录迁移为
   `legacy_untrusted`，不能通过新完成 Gate。CommitRecord 具备稳定顺序并由数据库强制 append-only。
3. 项目 Owner 可注册 Ed25519 Trusted Runner；Runner 使用最小权限独立 Principal、租约和单次
   nonce 领取 Job，服务端验证 canonical JSON 签名以及 job/spec/commit/environment 后，才投影
   `verified` CI/TestRun。普通 API Key 不能直接提交可信 CI 或机器验收结论。
4. `docker-postgres` TestEnvironment Provider 真实创建隔离容器，应用 SQL/JSON/CSV 快照并校验
   行数；凭证使用 AES-256-GCM 保存且每租约只下发一次，release/过期回收只有在真实容器销毁后
   才回到 available。未配置 Provider 继续 fail-closed 返回 501。
5. Issue resolve 必须绑定 verified ChangeSet 或可信证据；verify 必须由独立主体执行并绑定修复后
   的执行证据，high/critical 强制 Trusted Runner Attestation；verified 与 close 为显式两步。
   Resolution、Verification、RiskAcceptance 和证据引用均结构化、append-only，伪造终态不能解除
   Task Gate。
6. API E2E 场景 2/3 已从旧的纯文本 resolve/boolean verify 改为真实链路：Human Owner 开启 CI、
   注册 Runner、Runner 对修复 ChangeSet 的 Job 签名并完成、Reviewer 使用 Attestation 独立复验、
   显式关闭 Issue 后任务才允许 done。
7. Git 基线固定为 Repository 默认分支的 merge-base；外部验证在 fetch 前预留幂等工作租约，
   DNS 解析固定到已审查地址，私网、IPv4-mapped IPv6 和重复 fetch 均 fail-closed。
8. TestEnvironment 外部操作使用两阶段租约和 CAS 收口，Docker 资源运行在受管 internal bridge，
   不发布宿主端口，并使用受限数据库角色、只读 rootfs、cap-drop 和资源上限。
9. Issue Gate 按不可变历史最高 severity 裁决；复验证据不能扩张原 Issue 范围，high/critical
   强制 account 级独立身份。Attestation 信任撤销为 append-only，撤销后 resolve/verify 立即拒绝，
   已关闭 Issue 也会重新阻断 Task Claim/Completion Gate。
10. Acceptance Job 固定环境 generation、snapshot 和 expected checks；Runner 完成前必须领取当前
    claim attempt 的一次性环境凭证，旧轮次或未领取凭证不能伪造机器验收完成。

### 自动化证据

| 验证 | 结果 |
|---|---|
| Backend typecheck | 通过 |
| Backend 全量模块/API 测试 | 34 files / 205 tests 通过 |
| Git Verifier / ChangeSet 对抗测试 | 17 tests 通过（未知/跨仓库 SHA、服务端基线、branch mismatch、DNS/URL 边界、伪报、清理、fetch 前幂等、append-only） |
| Trusted Runner / CI / Machine Acceptance | 15 tests 通过，含当前 claim attempt 凭证消费约束 |
| 真实 Docker PostgreSQL TestEnv | 2 tests 通过；容器健康、快照落库、一次性凭证、release 与过期回收均实测 |
| Issue 可信修复与 Task Gate | 23 tests 通过，含撤销传播、历史最高严重级和范围约束 |
| API E2E | 9 files / 9 scenarios 通过；场景 2/3 含真实 Ed25519 Attestation |
| Frontend typecheck/build | 通过（仍有 Phase 5 大 chunk 性能告警） |
| Python Skill 离线测试 | 63 tests 通过 |
| OpenAPI 运行时覆盖门禁 | 152 runtime / 152 documented / 152 operationIds 通过 |
| OpenAPI YAML 审计 | YAML 可解析，运行时/文档/operationId 三方完全对齐 |
| 全仓 whitespace 检查 | `git diff --check` 通过 |

## Phase 4 验收

### 已实现

1. Requirement、Feature、Design、Contract 和 Task 已形成可连续操作的 Planning 工作台；Task
   详情返回需求、功能、设计、冻结 Contract Baseline、影响范围和依赖的完整关联。浏览器门禁从
   创建需求开始，经功能、设计、契约评审与冻结，最终创建并在数据库核验绑定 Baseline 的任务。
2. GraphProjection 成为 Graph API 和 Canvas 物化的统一关系源，覆盖 15 类实体、规范业务边和稳定
   排序；多个 Canvas View 只保存各自布局坐标，不复制或改变底层业务关系。
3. 文档编辑会话使用 PostgreSQL 软锁，TTL 为 90 秒、心跳为 30 秒；项目级编辑者快照经可靠
   Outbox/SSE 分发。浏览器会话使用一次性短期 stream token，API Key 和 Session 不进入 URL。
4. 前端 SSE reducer 按项目 sequence 去重并定向失效；未知事件 schema 触发项目级 resync，避免
   静默保留错误缓存。画布拖拽写入所选 View，并在另一浏览器 2 秒内同步。
5. Markdown 草稿按账户、项目、对象写入 IndexedDB；刷新后可恢复。版本冲突使用 diff3：非重叠
   修改自动合并后要求确认并二次保存，重叠修改显示 BASE/LOCAL/REMOTE 和冲突标记，在标记清除前
   服务端与 UI 均不接受保存。保存期间隔离自身 SSE/异步草稿恢复，避免成功保存后误回编辑态或冲突态。
6. Planning 阶段栏修复 column flex 压缩：标题和阶段导航不可收缩；浏览器测试使用真实鼠标点击，
   不使用 Enter、force click、JavaScript click 或滚动绕过，并断言导航与按钮的真实可点击高度。

### 自动化证据

| 验证 | 结果 |
|---|---|
| Backend 全量模块/API 测试 | 35 files / 211 tests 通过 |
| API E2E | 9 files / 9 scenarios 通过 |
| 浏览器 Planning + Collaboration | 2/2 通过，统一干净数据库与服务进程，26.6 秒 |
| 双浏览器协作专项 | 在线互见、软锁、SSE 内容同步、IndexedDB 恢复、diff3 自动合并、重叠冲突阻断、2 秒拖拽同步均通过 |
| Planning 浏览器专项 | 历史版本中真实鼠标完成当时的 Planning 实体创建链，数据库关联断言通过 |
| Frontend typecheck / Vitest / build | 通过；4 files / 14 tests（仍有 Phase 5 大 chunk 门禁待处理） |
| E2E typecheck | 通过 |
| Python Skill 离线测试 | 63 tests 通过 |
| OpenAPI 运行时覆盖门禁 | 155 runtime / 155 documented / 155 operationIds 通过 |
| 全仓 whitespace 检查 | `git diff --check` 通过 |

## Phase 5 验收

### 已实现

1. 生产配置集中校验并 fail closed：`PUBLIC_ORIGIN`、Secure Cookie、可信代理、Bootstrap、独立的
   Idempotency/Rate Limit 密钥和生产禁用 Seed 均在任何数据库或网络副作用前检查。Migration 使用
   advisory lock、逐文件事务和 SHA-256 checksum；缺文件、篡改和 head 落后会阻断 readiness。
2. Compose 取消关键秘密默认值，由 `init-compose-env.sh` 生成权限为 0600 的环境文件；后端镜像使用
   `node dist/main.js`，前端同源代理并明确阻断公共 `/internal/*`。空卷 smoke 覆盖 Bootstrap、Cookie
   Session、同源 API、安全头和静态缓存。
3. Presence、SSE 补偿、Outbox/Webhook Worker 与分布式限流均使用 PostgreSQL 共享事实；限流覆盖注册、
   登录失败及 Principal 读写，HMAC 摘要不保存原始身份。生产 readiness 检查数据库、全部 Migration
   checksum/head 及必需 Worker 首次成功与 freshness，总预算 500ms。
4. `/internal/metrics` 导出低基数 HTTP、PG Pool、队列、Presence、lease 和 Runtime Worker 指标；生产
   请求日志为有界 JSON，并递归屏蔽 Authorization、Cookie、Key、Token、Credential、CSRF、Password、
   Secret、数据库密码和请求 body。
5. 服务端搜索覆盖 Requirement、Feature、Task、Issue、Change Request，支持短编号、游标和项目隔离。
   Canvas 投影使用 project revision 和固定批量 SQL；默认返回 300、最大 2,000，支持加载更多和窗口外
   focus，热读不回扫五类业务大表，布局保留坐标并原子清理陈旧节点/边。
6. 前端 7 个业务页面路由懒加载，ELK 在独立 Web Worker 中执行；build 强制 raw/gzip bundle budget。1280
   顶栏与 390 移动导航/Canvas/Drawer 已适配，Modal/Drawer 焦点、搜索 active option、全局字距和不超过
   8px 的卡片/面板圆角已进入自动门禁。
7. 备份脚本使用一致性 snapshot 生成 archive 与 Manifest v3，记录 23 张关键表、Migration head、大小和
   双 SHA-256；恢复默认使用随机新库，验证不可变版本、身份关系、工作流 Revision/Basis 和跨项目一致性，
   成功或失败都清理临时库，并兼容校验和恢复历史 Manifest v2。
8. CI 扩展为 Backend、OpenAPI/文档、Frontend、API E2E、Browser、Skill、Backup/Restore 和 Compose
   Smoke 八个并行 Job；文档 manifest/checksum 确定性生成并进入门禁。Skill 删除旧 direct-approve、
   可变 Contract 引用和伪造 Git 证据示例，补齐可信 Agent Identity、绑定 Key 和项目 Agent Role 客户端。
9. 当前六阶段规范把需求分析、需求设计、任务拆分明确分离；Feature 由设计产生且不作为主画布节点。
   TestCase、Review、Issue、打回和 Agent assignment 继续作为节点内事实、计数与状态展示。
10. 任务拆分产生真实 Task；每个 Task 对应一个开发、一个测试和一个验收节点。Agent 对六阶段或对抗评审
    领取的是执行工作项，不会增加主画布节点。
11. Requirement 的 analysis/design/split 与逐 Task 的 development/verification/acceptance 都绑定不可变事实和
    独立 ReviewRound；历史批准失效时保留下游节点，并以 `blocked/context_stale` fail closed。
12. 六阶段节点沿用完整 Q 版人物、椅子、电脑和桌面工位，并置于连续办公室背景中；动画与 busy 状态仅
    表达 active execution，不替代 `available/pending_review/approved/changes_requested` 审核四态。

### 历史专项证据（不代表当前六阶段改造）

| 验证 | 结果 |
|---|---|
| Readiness / metrics / logger / Worker 专项（真实 PostgreSQL） | 10 files / 56 tests 通过 |
| 限流、Auth、App、Config 专项（真实 PostgreSQL） | 54 tests 通过；100 并发错误登录严格得到 20 x 401 + 80 x 429 |
| OpenAPI 运行时覆盖门禁 | 165 runtime / 165 documented / 165 operationIds 通过 |
| Canvas / Graph / Infra-Audit 专项 | 23 tests 通过；2,000 节点规模预算通过 |
| Canvas 规模浏览器专项 | 通过；覆盖默认 300 节点窗口、动态总量扩窗、窗外 focus、去重、拖拽与状态稳定 |
| Frontend unit / typecheck / build | 21 files / 81 tests、typecheck 和 production build 通过 |
| Bundle budget | 7 lazy routes；初始 JS gzip 126.5 KiB、最大异步 51.5 KiB、Worker 426.8 KiB、CSS 13.3 KiB |
| 1280/390 UI quality 专项 | Playwright 1/1 通过；含 axe serious/critical=0、Modal/Drawer 焦点归还和两张截图 |
| 空卷 Compose smoke | 通过；测试 project/volume/image 自动清理 |
| 非空备份恢复脚本演练 | `BACKUP_RESTORE_SCRIPT_TEST_OK=1`；篡改拒绝、危险恢复门禁和临时数据库清理通过 |

### Phase 17 最终同版本总回归

| 门禁 | 最终结果 |
|---|---|
| Backend | typecheck、53 files / 377 tests 通过；含六阶段门禁、迁移并发锁、存量重排、租约恢复、权限、状态机、幂等、事件和完成 Gate |
| Frontend | 29 files / 171 tests、typecheck、production build 通过 |
| Bundle budget | 7 lazy routes；初始 JS 396.5/128.1 KiB、最大异步 196.3/58.4 KiB、Worker 1407.0/426.8 KiB、CSS 70.0/13.3 KiB（raw/gzip） |
| OpenAPI | runtime / documented / operationIds = 168 / 168 / 168；路由展开脚本 5/5 通过 |
| API E2E | 9/9 scenarios 通过；覆盖正常完成、测试失败返工、评审打回、冲突、上下文过期、租约、幂等和实时协作 |
| Browser | 4 spec files / 5 tests 全通过；严格前序派生、原节点返工、Planning、Collaboration、2k Canvas、1280/390、六页签、动画、axe 和截图 |
| Skill | Python unittest 126/126 通过；Requirement/Task 六阶段客户端、占用与轮询守卫已对齐 |
| 文档 | manifest 79 files / checksum 80 entries、OpenAPI 和 `git diff --check` 通过 |
| 041 -> 044 升级 | 真实 pre-Phase 17 加密生产备份在隔离库应用 042-044；版本链错误=0，旧开放 Feature/ChangeSet Review/Assignment=0 |
| 历史投影兼容 | 两个 N=1 已完成生产项目均为 6 节点 / 5 主边且全部 done；未完成 Requirement 保持 1 节点 / 0 主边 |
| Backup / Restore | post-044 加密 Manifest v3、23 表恢复演练通过；document/business/workflow link errors 均为 0，临时库已清理 |
| Production | `livez/readyz/health=200`，Migration head 044，7 个 Canvas view 全部 projection v5；公共 `/internal/*=404`，CSP/HSTS/immutable asset 缓存通过 |

### Phase 16 历史同版本总回归

| 门禁 | 最终结果 |
|---|---|
| Backend 全量测试 | 50 files / 348 tests 通过；含层级投影负向回归、Issue 精确归属、Acceptance 完整 Gate、状态机、权限、幂等、限流、事件和迁移 |
| TypeScript | Backend、Frontend、E2E typecheck 全部通过 |
| OpenAPI | runtime / documented / operationIds = 165 / 165 / 165 |
| API E2E | 9/9 scenarios 通过 |
| Browser release suite | 5/5 通过；Planning、Collaboration、Canvas scale、1280 桌面和 390 移动 UI quality |
| Frontend | 22 files / 92 tests、production build 和全部 bundle budget 通过 |
| Bundle budget | 7 lazy routes；初始 JS gzip 127.2 KiB、最大异步 53.2 KiB、Worker 426.8 KiB、CSS 13.3 KiB |
| Skill | Python unittest 111/111 通过 |
| Canvas 专项 | Canvas 14/14、Graph 7/7、Task Gate 3/3；Issue 投影 4 files / 26 tests，验证当时的聚合拓扑、current evidence、精确 Issue、完整 Gate、分页、键盘分支和 position lock |
| Backup / Restore | 生产 pre-041 加密备份完成恢复演练；document version errors=0、business link errors=0，临时库已清理 |
| Compose / 生产 | 最终 Backend/Frontend 镜像构建、预算、滚动替换和健康等待通过；Readiness Head=`041_canvas_position_lock.sql` |
| 文档与仓库 | manifest/checksum、Markdown 链接、OpenAPI 和 `git diff --check` 通过 |

### 更早历史总回归

以下结果在更早版本执行，浏览器场景按单 worker 串行。它们只证明当时的发布基线，不代表当前六阶段
门禁派生模型的验收数字：

| 门禁 | 最终结果 |
|---|---|
| Backend 全量测试 | 48 files / 325 tests 通过；含状态机、权限、幂等、限流、事件、阶段证据 Gate 与数据库迁移 |
| TypeScript | Backend、Frontend、E2E typecheck 全部通过 |
| OpenAPI | runtime / documented / operationIds = 165 / 165 / 165 |
| API E2E | 9/9 scenarios 通过 |
| Browser release suite | 4/4 通过；Planning 真实点击阶段评审、Collaboration、Canvas scale、1280/390 UI quality |
| Frontend | 21 files / 81 tests、production build、7 lazy routes 和全部 bundle budget 通过 |
| Skill | Python unittest 111/111 通过；严格阶段在线 delivery smoke 已完成离线参数与流程守卫，生产试运行见部署后验收 |
| Backup / Restore | `BACKUP_RESTORE_SCRIPT_TEST_OK=1`；本轮已验证加密生产备份为 Migration head `039_ci_policy_reconciliation.sql`，19 表、版本链和业务关系错误均为 0 |
| Compose | 空卷构建和启动通过；Bootstrap、Cookie Session、同源 API、安全头与缓存全部通过并自动清理 |
| 文档与 CI | manifest 79 files、checksum 80/80；Markdown 本地链接 0 失效；actionlint 0 findings，8 Job 均有超时 |
| 仓库卫生 | `git diff --check` 通过；废弃页面、工具脚本、六份临时评审文档和生成物已清理 |

灾备首次指向被模块测试故意留在中间状态的 `collab_test` 时，恢复一致性检查正确拒绝了缺失 Task 版本链；
使用全新 migrate + seed 的专用 `collab_backup_fixture` 后完整演练通过。CI 固定使用该独立夹具，不复用测试库。

## 原对抗评审收口

| 评审维度 | 收口结论 | 正式环境边界 |
|---|---|---|
| 安全与身份 | 可信 Principal/RBAC、Human Session、CSRF、审计、幂等、独立密钥和共享限流已实现并通过回归 | 生产 Secret、TLS 和可信代理配置 |
| 业务逻辑与产品闭环 | 版本化文档、冻结 Baseline、集中 Gate、Planning、工作池、Change Request 和证据链已通过 9 条 API E2E | 业务团队的真实项目试运行 |
| 外部证据 | Git Verification、Trusted Runner、真实 TestEnv、Issue resolve/verify/close 证据约束已收口 | 隔离生产 Provider 权限和 Runner 密钥托管 |
| HA 与稳定性 | PostgreSQL Presence/Outbox/lease/限流、SSE 补偿、readiness、优雅关闭和双实例限流已验证 | 发布拓扑的多副本故障演练与 SLO |
| 规模与性能 | 服务端搜索、300-2,000 Canvas 窗口、固定批量投影、lazy route、Worker 和 bundle budget 已收口 | 发布环境容量/SLO 基线 |
| 易用性、UI、移动与无障碍 | Planning/图谱/Drawer、Q 版状态、1280/390 响应式、焦点管理和 axe 已完成历史浏览器回归 | 当前六阶段目标团队可用性走查 |
| 运维与灾备 | 安全 Compose、内部 metrics、结构化脱敏日志、Manifest v3（兼容 v2 恢复）和真实恢复演练已收口 | 定时备份/WAL、告警和值班演练落地 |

原六份阶段性评审报告中的有效发现、方案和验证证据已归并到本报告及正式规范；这些临时报告已删除，
后续不得再把它们作为实现或验收真源。

## 生产部署边界

`https://agents.gamejoy.life` 已在 2026-07-13 完成 Phase 17 发布。发布前生成并恢复验证 Migration 041 的
加密备份；停旧 Backend 写入后，由候选镜像原子应用 042-044，再启动新 Backend/Frontend。`readyz` 的
`latestLocal/latestApplied` 均为 `044_retire_changeset_reviews.sql`，数据库、Migration 和必需 Worker 均为
`ok`；公共 `/internal/*` 返回 404，入口 CSP/HSTS 和 hashed asset immutable 缓存有效。

全部 7 个生产 Canvas view 已使用正式投影函数重物化到 projection v5。两个历史 N=1 完成项目的项目视图和
需求视图均为 6 节点 / 5 条 `workflow_next` 边且全部 done；未完成 Requirement 仍为 1 节点 / 0 主边。
post-044 备份为 `post_phase17_v5_20260713T124155Z_342986.dump.age`，Manifest v3 的 23 表计数、版本链、
业务关系和工作流关系恢复检查全部通过，临时演练数据库已删除。

Phase 0-5 历史基线已通过仓库和单机生产核对，但这不表示当前六阶段制品或任意环境可直接承载生产事实源。
扩大正式生产负载前仍必须：

1. 配置 TLS、可信代理、Secure Cookie、Secret Manager、最小权限 PostgreSQL 和隔离 TestEnv Worker；
2. 落地 Prometheus 指标、告警路由、日志留存、容量压测与明确的 SLO；
3. 配置定时全量备份 + WAL/PITR，并由值班人员在目标基础设施完成恢复和多副本故障演练；
4. 将 CI 八个 Job 设为 `main` 分支必需检查，发布系统只晋级同一通过的 commit SHA 和构建制品。
