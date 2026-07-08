# 对抗审核汇总报告 · 第二轮（R2，整合版）

日期：2026-07-07
方式：五个独立对抗评审代理（业务闭环 / 功能完备 / 交互流程 / UI 审美 / 工程化）+ 主评审对全部 P0 独立读码复核。评审基线为当前工作区（含 Phase 7 之后的未提交改动）。
关系：本报告整合并接续 `ADVERSARIAL_REVIEW.md`（R1，2026-07-07 上午）。R1 聚焦协作闭环单点缺陷；R2 覆盖五维并核查 R1 修复情况。

---

## 0. 总评

**骨架优秀、内核扎实、最后一公里大面积断链。** 后端核心域（状态机、租约、幂等、事务、证据驱动完成裁决）高于原型水准，Agent 侧易用性接近"照文档能跑通"；但 7 个已实锤 P0 打穿三大卖点：图谱（零连线、节点只投影一次）、实时可观测（浏览器端收不到任何 SSE 事件却显示已连接）、可验证闭环（协议路径提交必炸、失败态任务孤儿、验收报告失真）。

| 维度 | 评分 | 一句话 |
|---|---|---|
| 业务逻辑闭环 | 6.5/10 | 7 环闭合且失败路径完整；交付主环被快照分裂打断，冲突/CI/死亡恢复三环断裂 |
| 功能完备与易用 | 6/10 | Agent 侧 8.5，人类侧 3.5——"看得见、管不了" |
| 交互流程 | 4/10 | 8 步旅程 2 断 3 勉强，实时层与反馈通道双失效 |
| UI 审美 | 5/10 | 设计语言及格，"施工烂尾"：一批组件有类名无 CSS |
| 工程化 | 5.5/10 | 事务/迁移/测试纪律近满分；CI/部署/备份/可观测性接近零 |

---

## 1. R1 修复情况核查表

| R1 条目 | 状态 | 备注 |
|---|---|---|
| P0-1 租约过期任务卡死 | **半修** | sweepExpiredLease 已加，但只回收 claimed/in_progress；失败态（test_failed/review_failed 等）过期仍永久孤儿 → **R2 P0-2** |
| P0-2 blocked 无出口 | 已修 | POST /tasks/{id}/unblock（task.controller.ts:722） |
| P0-3 context_stale 无出口 | 已修（API 侧） | POST /tasks/{id}/context/refresh；但 skill 客户端与前端均未接 → R2 P1 |
| P0-4 design freeze / contract 端点缺失 | 已修 | 端点已补；未回填 OpenAPI → R2 P2 |
| P0-5 幂等键不含 URL | 已修 | request_hash 纳入 method+path；并发重放窗口仍在 → R2 P2 |
| P0-6 required 空集绕过 complete | 已修 | 零 passed TestRun 不放行（未提交），但未同步测试 → 2 个红测试 |
| P0-7 前端可看不可动 | 已修 | ActionBar 按状态机渲染合法动作 |
| P0-8 "为什么红"断链 | 已修 | 抽屉失败原因/复现命令/日志区块完整 |
| P0-9 画布搜索/过滤/聚焦 | **半修** | GlobalSearch 已有；状态过滤器是死代码（无 UI 入口）；定位高亮类无 CSS |
| P1 快照不含上游版本 | **修复引入回归** | claim 落对象映射格式 + 提交校验（未提交代码），但 GET context-package 用数组格式原位覆写 → **R2 P0-1** |
| P1 超范围只告警 | 已修（未提交） | 默认 409 + overrideOutOfScope；未同步测试 → 红测试 |
| P1 打回循环无上限 | 已修 | escalation.ts；升级 Issue 不去重 → R2 P3 |
| P1 reopen 不作废证据链 | 已修 | 活跃 ChangeSet 置 superseded |
| P1 软锁未实现 | **未修** | 前后端仍整体缺失，验收报告却计"通过" → R2 P0-7 |
| 视觉-1 色板降饱和 | **修复引入回归** | 只改了 status.ts，global.css 未同步 → 双色板并存（R2 P1） |
| 视觉-1 节点左侧 3px 状态条 | **半修** | NodeCard 加了 span，`.node-card__bar` 无 CSS → 渲染 0 尺寸不可见（R2 P1） |
| 视觉-2 小人重画 | 已修 | 四态动画质量高；celebrate 手臂无过渡 → R2 P3 |

**教训**：R1 的修复没有配套回归测试与跨端同步检查，两处修复直接制造了 R2 的 P0/P1。

---

## 2. R2 已实锤 P0（7 条，全部经独立复核）

| # | 缺陷 | 证据 | 修复方向 |
|---|---|---|---|
| 1 | **协议标准路径提交必炸**：claim 写对象映射快照，GET context-package 用数组格式原位覆写，changeset 校验器 `Object.entries` 遍历数组 → 以 "0" 查 uuid → 500 | task.controller.ts:76-99；agent-context.controller.ts:543-583；changeset.controller.ts:124-135 | context-package 复用 buildContextSnapshotJson；补"GET 后提交"回归测试 |
| 2 | **失败态任务租约过期永久孤儿**：sweep 只回收 claimed/in_progress；提交要租约、claim 只认 ready、release 要活跃租约、reopen 只认 done | task.controller.ts:118-146（:130） | sweep 覆盖 test_failed/review_failed（回 ready + supersede 活跃 ChangeSet） |
| 3 | **浏览器端实时层整体失效**：后端命名事件（`event:` 字段），前端只挂 `onmessage` → 一个业务事件都收不到，lastEventId/resync 全失效，状态栏却显示"已连接"。e2e 通过是因为手写解析绕过 EventSource 语义 | events.controller.ts:124；useEventStream.ts:113；e2e/src/api.ts:340 | 统一 SSE 信封契约（data 含 eventType），三端同步 |
| 4 | **图谱零连线**：后端 sourceNodeId/targetNodeId/relationType vs 前端读 e.source/e.target/e.edgeType | canvas.controller.ts:178-182；canvasMapping.ts:91-92 | 前端类型与映射对齐后端 |
| 5 | **节点只投影一次**：全后端仅一处 INSERT canvas_nodes 且仅 count===0 时触发；新建实体永不上图 | canvas.controller.ts:97,126-134 | GET /canvas 改增量投影（补缺失节点/边，幂等） |
| 6 | **编辑丢稿矩阵**：无 dirty 保护 + 抽屉以 version 为 key，版本一变编辑器重挂丢稿，409 冲突面板被架空 | DetailDrawer.tsx:341；CanvasPage.tsx:104；全仓无 beforeunload | 去 version-key、编辑中不清稿、关闭/切换需确认 |
| 7 | **验收报告失真**：总结论勾"通过"，但软锁前后端整体不存在（AC-106）、AC-104 以从未被测过的"前端 useEventStream 消费"为证据 | docs/ACCEPTANCE_REPORT.md:17,64,66 | 改"有条件通过"+ 每条 AC 标注验证层级 |

---

## 3. R2 分维度发现（P1/P2 精选）

### 3.1 业务闭环
- [P1] 冲突只生不灭：无任何 `UPDATE conflicts`；critical 冲突把双方任务永久移出可领取列表（conflict.controller.ts 全文件；agent-context.controller.ts:179-181）
- [P1] claim 不做 critical Issue/冲突前置检查，列表拦、直连不拦（task.controller.ts:547-571 vs agent-context.controller.ts:163-182）
- [P1] `passed` 不在 stale 传播范围，complete 不校验快照过期 → 可基于已变更上游完成任务（context-stale.ts:13-16；changeset.controller.ts:280-341）
- [P1] CI 环整体缺失：ci_start/ci_passed/ci_failed 零调用点；Agent 自报 ciStatus:'failed' 照样能 done
- [P2] Review 可把 superseded ChangeSet 复活为 approved（review.controller.ts:108-147）
- [P2] 幂等并发重放不闭合：并发同 Key 双执行双提交（infra.ts:29-51）
- [P2] 契约 CR 只波及显式链接任务；freeze 重冻结不触发传播（change-request.controller.ts:72-81；contract.controller.ts:146-152）
- [P2] 死状态/死命令批：clarifying、requirement/feature.blocked（且两表无 previous_status 列）、design/contract.deprecated、issue.fixing、task.testing（无入边）
- [P2] ImpactArea 创建后不可改：超范围被拒后只能 override 硬闯（task.controller.ts:386-407）
- [P3] 升级 Issue 不去重（第 4/5/6 次提交各多一条 critical）；设计 approve 级联把 draft 契约直接批掉；feature.accept/requirement.complete 是死代码（人工验收被自动推导取代，规格内部打架）

### 3.2 功能完备
16 项验收：11 完整 / 5 部分（画布仅 3 类节点上图、软锁缺失、冲突前端零 UI、CR 人类零入口、在线列表晚加入盲区）。
- [P1] skill 缺 `refresh_context`/`unblock_task`：Agent 遇 CONTEXT_STALE/blocked 按文档自救无效会卡死
- [P1] 测试环境无登记 API（池只能 seed 注入）、无前端 UI
- [P2] 人类断点：Issue 无法 close（而 complete 口径 verified 不算了结→纯人类路径卡死）、任务 release/reopen/unblock、契约冻结均无 UI；前端只能创建项目/需求；成员/仓库管理无 UI；无任何通知机制
- [P2] API 文档漂移：/decisions、/canvas/edges、/canvas/views/{id} 未实现；9 个实现端点未回填 OpenAPI；决策记录名存实亡
- [P3] COMPLETION_CHECK_FAILED 错误码从未发出（实为 INVALID_STATE）；stream token/outbox 单实例假设未在文档标注

### 3.3 交互流程
- [P1] 状态过滤器死代码（setStatusFilter 零调用点）；规格 5 种画布视图仅实现 2 种
- [P1] design_doc 类型规范化不一致：保存后回显旧内容、再编辑跟自己打版本冲突（DetailDrawer.tsx:243,257 vs :342、useEventStream.ts:89）
- [P1] 在线列表无 presence 快照：后进入者看不到已在线者；断线期间的 offline 永远漏
- [P2] 深链不可用（选中/抽屉/视口不进 URL）；抽屉开着按返回键直接离开页面
- [P2] 搜索定位失败零反馈 + 旧 focusRequest 潜伏"幽灵跳视口"（CanvasWorkspace.tsx:128-131）
- [P2] 401 静默踢出无解释；登出不清 React Query 缓存（换账号闪现旧数据）
- [P3] projects/getMe 查询失败无提示；Modal 无焦点陷阱；Toast 固定 5s 无 hover 暂停

### 3.4 UI 审美
- [P1] 新组件 CSS 整批缺失（toast/modal/global-search/canvas-legend/drawer__actions 等 + `.node-card__bar` 0 尺寸）
- [P1] 聚合状态词汇脱节：后端 red/orange/yellow/gray/green vs 前端 aggregatedTone 只认 danger/conflict/…→ 永远失效
- [P1] 双色板并存（global.css #F0564A vs status.ts #E5484D）；`--c-*-text` 变量不存在
- [P1] 前后端逐状态色 5 组冲突（issue.resolved 前端绿最误导）
- [P2] 主按钮白字 on #5B8DEF ≈3.2:1 不达 AA；全 emoji 图标体系；blocked/conflict 节点小人在微笑呼吸；间距/字号无栅格
- [P3] 无暗色/无响应式断点；celebrate 手臂瞬移；加载/空态呈现不统一

### 3.5 工程化
运行验证：typecheck 双绿；backend 测试 **102/104**（2 红 = 未提交行为收紧未同步断言）。
- [P1] seed 默认植入 dev-key（scopes=`*`）且生产 compose 显式开启（main.ts:12；seed.ts:83-89；docker-compose.yml:23）
- [P1] docker compose 起不来：backend/frontend 无 Dockerfile；无 restart/healthcheck；Vite 变量运行时传递无效
- [P1] 无优雅关闭、无 pool.on('error')、无 unhandledRejection 策略（main.ts；db.ts:11）
- [P1] 备份/恢复零落地（规格承诺每日备份+月度演练）
- [P2] CI/lint/前端测试全为零（规格承诺 10 阶段流水线）；无 requestId/耗时日志；audit_logs 的 request_id/ip 列从不填；audit 只落 3 类事件
- [P2] idempotency_records 快照存明文 rawKey；api-key 创建回调逃逸幂等事务（auth.controller.ts:91-100）
- [P2] SSE delivered 集合只增不减；多实例部署事件互丢
- [P3] 12 个动作端点直读 req.body?.note 绕过 zod（无长度上限）；测试固定库名锁死并行；start 用 tsx 跑生产；迁移无 advisory lock；孤儿 codemod 脚本

---

## 4. 根因：四个系统性模式

1. **契约漂移无兜底**：边字段、SSE 派发、聚合状态词汇、快照 schema、错误码——五处独立"两端各说各话"。系统卖点是契约冻结与版本校验，自己的前后端之间却没有共享类型/契约测试。
2. **"绿灯偏置"验收**：e2e 全是 API 层，前端消费路径零覆盖；"后端广播成功"被写成"实时刷新通过"。
3. **无 CI 让"验证过"随时失效**：P0-1 正是 E2E 全绿之后的未提交改动引入的。
4. **修复未配回归测试则修复即风险源**：R1 两处修复直接制造 R2 的 P0-1 与双色板。

## 5. 统一修复路线图

**第一梯队 · 救活三大卖点（已于 2026-07-07 修复完成）**
- [x] P0-1 统一快照 schema（context-package 复用 buildContextSnapshotJson）+ "GET 后提交"回归测试
- [x] P0-2 sweep 覆盖 test_failed/review_failed + 失败态回收回归测试
- [x] 修 2 个红测试（超范围默认 409 + override 放行；零测试门 409 + 补跑通过）
- [x] P0-3 SSE 信封契约统一：后端改发无名事件（data 含 eventType）+ 前端 resync 处理 + e2e 解析器从 data 派生 event + events.spec 断言更新
- [x] P0-4 边字段映射（sourceNodeId/targetNodeId/relationType）+ aggregatedTone 对齐五色枚举 + 过滤比较修正
- [x] P0-5 画布增量投影（保留已有节点坐标，补缺失节点/边，幂等）+ 回归测试
- [x] P0-6 编辑脏保护（canvas store 统一守卫关闭/切换/退出编辑 + beforeunload）+ 去 version-key remount（409 冲突面板恢复可达）
- [x] 补齐缺失 CSS（toast/modal/global-search/canvas-legend/drawer 动作与关联区块/timeline__target/节点色条/搜索高亮/过滤弱化）+ 色板统一到 :root 单一真源（含 --c-*-text、primary 加深至 AA）
- [x] 全量验证：backend/frontend typecheck 双绿；backend 107/107（+3 回归测试）；e2e 9/9；前端生产构建通过

**第二梯队 · 敢上生产（2026-07-08 修复完成）**
- [x] seed 改 opt-in：显式 SEED=true 或本地嵌入式 PG 开发模式才注入；compose 不再设 SEED（生产不再自带 dev-key）
- [x] 优雅关闭（SIGTERM/SIGINT → close→closeAllConnections→pool.end）+ pool.on('error') + unhandledRejection/uncaughtException 策略
- [x] Dockerfile×2（后端多阶段 tsc→node dist；前端 vite→nginx 反代 /api，删除幻影 VITE_API_BASE_URL）+ compose 加固（镜像 pin、healthcheck、restart、PG 默认不对外发布）
- [x] scripts/backup.sh（pg_dump custom + 30 天轮转）+ restore.sh + 说明（恢复演练本身需在含 Docker 环境执行）
- [x] 最小 CI（.github/workflows/ci.yml：backend typecheck+test、e2e 九场景、frontend build、skill pytest；Linux 上用 PG 服务容器替代 Windows 专用嵌入式 PG）
- [x] 冲突闭环：POST /conflicts/{id}/resolve、/acknowledge；任务 done 同事务自动解除关联冲突；claim 硬阻断 open critical 冲突与未了结 critical Issue（有意不拦 high：失败返工必须可重领，列表推荐口径仍为 critical+high）
- [x] skill 补 refresh_context / unblock_task + ContextStaleError 指引修正（只重取上下文包不会恢复状态）
- [x] 幂等并发闭合（快照 INSERT 冲突 → 回滚业务写入并重放赢家快照）+ sanitizeSnapshot 钩子剥离 rawKey（重放返回 rawKey=null，明文不入库）+ api-key 创建改用事务 client、审计移出事务
- [x] 验收报告改"有条件通过"+ 新增 §8 R2 复核修订（验证层级口径）
- 验证：backend typecheck 绿、模块测试 111/111（+4 条本梯队回归测试）、e2e 9/9

**遗留到第三梯队执行时顺带**：docker compose 全链路冒烟（需含 Docker 环境）；每月恢复演练制度化。

**第三梯队 · 体验补全（2026-07-08 完成主体）**
- [x] 人类操作补全：Issue close（verified→closed + open/fixing 可"不修复关闭"，打通纯人类路径的 complete）；任务 释放/解除阻塞/刷新上下文 按钮（ActionBar）
- [x] 治理页「冲突与变更」：冲突列表（状态过滤 / 双方任务直达抽屉 / acknowledge / resolve，critical 阻断提示）+ CR 审批全流程（影响分析→接受/拒绝→执行→关闭，接受前有影响确认）
- [x] presence 快照：SSE 连接建立即下发当前在线列表（含自己），前端全量替换在线表——消除"晚加入盲区"与断线漏 offline；顺带修复 agent.online 名字取不到（payload 无 actor 字段，此前显示"未知 Agent"）
- [x] design_doc 查询键规范化（保存后回显旧内容 / 自我版本冲突）
- [x] 401 踢出给出可见原因（登录页展示"Key 被吊销或过期"）；会话结束清空 React Query 缓存（换账号不闪现旧数据）
- [x] 搜索定位目标不在当前画布 → toast 反馈并放弃请求（同时消灭"幽灵跳视口"）
- [x] 深链：选中实体写入 `#/?e=type:id`（replaceState 不污染历史），刷新/分享直达节点抽屉并定位
- 验证：前端构建绿、backend typecheck 绿、模块测试 111/111、e2e 9/9

**CI 集成专项（2026-07-08 完成，Phase 11）**：业务 P1"CI 环整体缺失"闭环——设计文档
`docs/spec/03_backend/09_CI_INTEGRATION.md`；项目级 opt-in（ci-config，默认关闭零影响）；
独立 CI Runner 身份经 `/ci/pending` 领活、`/changesets/{id}/ci-runs` 回报（提交者自报 403）；
推导加 CI 门（评审先到也不能越过），failed 显式回退 in_progress + 自动 Issue（sourceType=ci_run）；
完成裁决新增 ci_passed 条件；证据含 runUrl/reportHash/checks；skill 补三方法。
死状态 ci_running/ci_passed/ci_failed 全部激活。验证：后端 115/115（+4 CI 用例）、e2e 9/9。

**明确遗留（需产品决策或专项排期）**：通知机制（离线人员感知评审/审批等待）；SVG 图标体系替换 emoji；成员/仓库/测试环境管理 UI；前端创建功能点/设计/任务表单；状态机死状态裁决（clarifying/fixing/deprecate 等补端点或从 04 真源删态，ci_* 已由 CI 专项激活）；reportHash 自动核验与 CI Runner 参考实现；前端项目设置页的 CI 开关与 runUrl 展示；Playwright 浏览器端冒烟；docker compose 全链路冒烟与恢复演练（需含 Docker 环境）。
