# 代码评审报告 R3 · 优化专项（实现层）

日期：2026-07-09
方式：全量读码（后端 21 模块 / 前端 / Skill / E2E / 迁移 / 部署面）+ Linux 环境实际运行验证。
基线：接续 `ADVERSARIAL_REVIEW.md`（R1）与 `ADVERSARIAL_REVIEW_R2.md`（R2）。R1/R2 已修复项经抽查确认不再重复；本报告聚焦**新发现的问题、后续优化方向与设计方案**。
阅读顺序：业务流程与交互设计缺陷（主篇）见 `DESIGN_REVIEW_BUSINESS_FLOW.md`，产品力与 UI 实测（附篇）见 `DESIGN_REVIEW_PRODUCT_UI.md`——设计层问题的优先级高于本文件的实现层问题。

---

## 0. 运行验证结论（Linux + PostgreSQL 16 容器）

| 项 | 结果 |
|---|---|
| backend `npm test` | **118/118 全绿**（21 个文件，37s） |
| e2e 九场景 | **9/9 全绿** |
| frontend `npm run build` | 通过（含 1 个 >500 kB chunk 警告） |
| backend/frontend typecheck | 双绿 |

R2 第一/第二梯队修复（SSE 信封、画布增量投影、失败态租约回收、快照 schema 统一、Dockerfile/CI/备份、seed opt-in、优雅关闭）经读码复核**均已落地且有回归测试**。

## 1. 总评

**正确性内核扎实，主要矛盾已经转移。** 状态机、租约、幂等、事务纪律、证据驱动的完成裁决、上下文版本校验，这些"系统卖点"的实现质量高于同规模项目常态；注释写约束与动机、每处修复标注来源审核条目，可维护性意识好。

经过 R1/R2 两轮修复，剩余风险集中在四类，本报告按此组织：

1. **并发边界**——低概率但真实的竞态/死锁/毒化路径（§2）；
2. **数据规模增长**——索引缺口、只增不删的表、O(N×M) 热路径，"现在没事、数据量上来必炸"（§3）；
3. **安全硬化**——开放注册、默认口令、SSRF、无限流（§4）；
4. **架构约束与工程杂项**——单实例内存态、契约漂移无兜底、可观测性为零（§5）。

§6 给出重点方案的具体设计，§7 是分梯队落地路线图。

---

## 2. 并发与正确性缺陷（P0/P1）

### 2.1 [P0] 幂等键过期后被永久毒化：复用必 409

- **证据**：`common/infra.ts:71-77`（`INSERT ... ON CONFLICT DO NOTHING`）、`infra.ts:52-56`（读快照带 `expires_at > now()` 过滤）、全仓无任何 `DELETE FROM idempotency_records`。
- **机制**：记录过期后**行仍在表里**。同一 `(account_id, key, scope)` 再次使用：前置读被 `expires_at` 过滤 → 判定"无快照"→ 执行业务 → INSERT 撞唯一键 → `IdempotencyRace` → 回滚业务 → 再读快照仍为空 → 抛 `IDEMPOTENCY_KEY_REUSED` 409。**此后永远 409**。
- **影响**：使用稳定幂等键的 Agent（如按 taskId 派生 key，Skill 文档鼓励"重试复用同一 key"）在 24h 后同一操作永久失败；且业务已回滚，无副作用但不可自愈。
- **修复方案**（二选一，建议 a+b 都做）：
  a. INSERT 改为对过期行的条件抢占：
  ```sql
  INSERT INTO idempotency_records (...) VALUES (...)
  ON CONFLICT (account_id, idempotency_key, scope) DO UPDATE
    SET request_hash = EXCLUDED.request_hash,
        response_snapshot = EXCLUDED.response_snapshot,
        created_at = now(), expires_at = EXCLUDED.expires_at
    WHERE idempotency_records.expires_at <= now()
  RETURNING id
  ```
  `rowCount = 0` 才视为真并发冲突（活跃赢家存在）。
  b. 每日清理任务删除 `expires_at <= now() - interval '1 day'` 的行（见 §6.5 数据生命周期）。
- **补测试**：`过期后复用同一 Idempotency-Key 应重新执行而非 409`。

### 2.2 [P0] agent_identities 先查后插竞态 + 无唯一约束

- **证据**：`common/auth.ts:58-74`（SELECT 未命中则 INSERT）；`001_base_schema.sql:37-48` 无 `UNIQUE(api_key_id, name)`。
- **机制**：同一 Agent 的两个并发首请求都 SELECT 落空 → 各自 INSERT → **同名 Agent 两个 id**。此后不同请求随机解析到不同 id，而租约持有者校验按 `agent_id` 精确比对（`task.controller.ts:158-162`）→ 同一个 Agent 心跳/提交**间歇性 403**，极难排查。
- **修复方案**：
  1. 迁移补唯一索引（`api_key_id` 可空，用表达式索引闭合 NULL）：
     ```sql
     CREATE UNIQUE INDEX uq_agent_identities_key_name
       ON agent_identities (COALESCE(api_key_id, '00000000-0000-0000-0000-000000000000'::uuid), name);
     ```
     （先写清理脚本合并存量重复行：保留最早 id，UPDATE 各引用表后删冗余。）
  2. 中间件改原子 upsert：`INSERT ... ON CONFLICT ... DO UPDATE SET updated_at = now() RETURNING id, role`，一次往返完成注册/复用（顺带减少每请求 1 次查询，见 §3.1）。

### 2.3 [P1] recomputeUpstreamStatus / markTasksContextStale 锁序不定 → 可死锁

- **证据**：`common/upstream-status.ts:69-81`（`for (const featureId of featureIds)` 逐个 `FOR UPDATE`，Set 迭代序 = 插入序 = 关联表无序查询的返回序）；`common/context-stale.ts:30-51`（taskIds 逐个锁）。
- **机制**：任务 T1（关联 F1、F2）与 T2（关联 F2、F1）并发流转：T1 事务锁 F1→等 F2，T2 事务锁 F2→等 F1，AB-BA 死锁。PG 会检测并回滚一方，但对 Agent 表现为偶发 500，且回滚的是整个业务事务。CR accept 批量 stale 多任务时同理。
- **修复方案**：加锁前排序，全局统一锁序：
  ```ts
  for (const featureId of [...featureIds].sort()) { ... }
  for (const requirementId of [...requirementIds].sort()) { ... }
  for (const taskId of [...taskIds].sort()) { ... }
  ```
  三行改动消除整类风险。

### 2.4 [P1] accounts.display_name 先查后插竞态

- **证据**：`auth/auth.controller.ts:30-31`；schema 仅 email 有 UNIQUE。
- **机制**：并发注册同名 → 双账户。seed 幂等判断（`seed.ts:72`）同样按 display_name 查。
- **修复**：`ALTER TABLE accounts ADD CONSTRAINT uq_accounts_display_name UNIQUE (display_name);` + 捕获 23505 映射为现有 `ACCOUNT_EXISTS` 409。

### 2.5 [P2] 同类小项

| 问题 | 证据 | 方案 |
|---|---|---|
| `api_keys.key_hash` 无唯一约束（理论碰撞/重复插入无兜底，且见 §3.1 无索引） | `001:24-35` | `CREATE UNIQUE INDEX uq_api_keys_hash ON api_keys(key_hash)` |
| detectConflicts 并发盲区：两任务同时创建互相看不到对方未提交的 impact_areas → 漏检或双写重复冲突行；无唯一约束兜底 | `conflict.controller.ts:76-142` | open 冲突加部分唯一索引（`(project_id, conflict_type, area_type, area_identifier, md5(task_ids::text)) WHERE status='open'`）+ `ON CONFLICT DO NOTHING`；漏检由任务 PATCH/提交时的复检自然补偿 |
| 升级 Issue 不去重（R2 P3 残留）：block→unblock→再提交，每次超限都新建 critical Issue | `changeset.controller.ts:219-235`、`escalation.ts` | escalate 前查同 task 的 open `source_type='escalation'` Issue，存在则复用 |
| webhook 投递结果与 outbox `published` 状态解耦：推送后进程崩溃 → 重复投递；多实例部署必重复消费（无 `FOR UPDATE SKIP LOCKED`） | `events.controller.ts:182-203` | 单实例下可接受（SSE 端有 Last-Event-ID 去重）；写明约束，多实例方案见 §6.3 |

---

## 3. 性能与规模（P1：数据量增长后的确定性退化）

### 3.1 鉴权热路径：每请求全表扫 + 每请求一次写

全系统最热的代码路径是 `authMiddleware`（所有请求过一遍），当前每请求：

1. `WHERE k.key_hash = $1` —— **api_keys 无 key_hash 索引，全表扫**；
2. 带 X-Agent-Name 时再查 agent_identities —— **无 (api_key_id, name) 索引，全表扫**；
3. fire-and-forget `UPDATE api_keys SET last_used_at = now()` —— **每请求一次写放大**（含 WAL、行版本、索引维护）。

**方案**（合并 §2.2 一起做）：

- 迁移 008 补两个唯一索引（同时解决约束问题）；
- `last_used_at` 节流：`UPDATE ... WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '60 seconds')`；
- 进程内鉴权缓存：`Map<keyHash, { ctx, expiresAt }>`，TTL 60s；revoke 端点同进程主动失效。撤销延迟上限 = TTL，在安全文档标注（单实例部署下即全局生效）。命中后鉴权 0 次 DB 往返。

### 3.2 缺失索引清单（迁移 008 一次补齐）

| 索引 | 服务的查询 |
|---|---|
| `issue_links(target_type, target_id)` | claim 阻断检查、complete 裁决、claimable 列表、context-package、delivery 推导——**出现频率最高的缺口** |
| `conflicts USING GIN(task_ids) WHERE status IN ('open','acknowledged')` | `task_ids @> ARRAY[...]`（claim、claimable、context-package、complete 自动解除） |
| `context_snapshots(task_id, created_at DESC)` | changeset 提交校验"最新快照"、context-package |
| `test_runs(test_case_id, changeset_id, executed_at DESC)` | `requiredCaseLatestRuns` 相关子查询（complete/推导每次执行 2×用例数次） |
| `event_outbox(created_at, id)` | SSE Last-Event-ID 补发（表只增不删，现状越补越慢） |
| `issues(project_id, source_type, status)` 或按需 | delivery 推导的"来源 Issue 未了结"检查、escalation 去重 |

### 3.3 context-package：~20 个串行查询

`agent-context.controller.ts:307-616` 是 Agent 最高频接口，串行 await 约 20 个独立查询。

**方案**：
- 按依赖分层并行化：第一层 task；第二层 `Promise.all`(features, impactAreas, dependencies, openConflicts, linkedIssues, changesets, testCases, testRuns, decisions, timeline)；第三层依赖 featureIds 的（requirements, designDocs, relatedTasks）再 `Promise.all`。往返轮次从 ~20 降到 3-4。注意并行查询各自从池取连接，池 max=10 需评估（或限并发 5）；
- 列裁剪：多处 `SELECT *` 拖出 markdown/jsonb 大字段而响应并不需要全部（如 relatedTasks 只需摘要字段）；
- 可选：响应加 `ETag`（用项目 timeline 最大事件 id 派生），Agent 轮询时 304 免装配。

### 3.4 detectConflicts：O(本任务范围 × 项目活跃范围) 内存两两比对

`conflict.controller.ts:76-142`：每次任务创建/PATCH 把全项目活跃任务的全部 impact_areas 拉进内存双重循环，每个命中再发一次去重 SELECT。项目达到几百活跃任务×每任务多个范围时，创建任务会明显变慢（且都在写事务内，拉长锁持有时间）。

**方案**：下推 SQL 一次取回真实冲突候选对（利用现有 `idx_impact_areas_key`）：

```sql
SELECT o.task_id, o.area_type, o.area_key, o.change_type, t.title, m.area_key AS my_key, m.change_type AS my_change
FROM impact_areas m
JOIN impact_areas o ON o.project_id = m.project_id AND o.area_type = m.area_type
 AND o.task_id <> m.task_id AND o.change_type <> 'read'
 AND (o.area_key = m.area_key
      OR (m.area_type = 'path' AND (o.area_key LIKE rtrim(m.area_key,'*') || '%'
                                 OR m.area_key LIKE rtrim(o.area_key,'*') || '%')))
JOIN tasks t ON t.id = o.task_id AND t.deleted_at IS NULL AND t.status = ANY($2)
WHERE m.task_id = $1 AND m.change_type <> 'read'
```

命中对批量 `INSERT ... ON CONFLICT DO NOTHING`（配合 §2.5 的部分唯一索引，去重 SELECT 整个消失）。path 前缀语义与现 `areaOverlaps` 对齐后以单元测试锁住等价性。

### 3.5 图谱/画布全项目装载

`graph/aggregate.ts:43-123`：每次 GET /canvas、GET /graph 全量 `SELECT *` 7 张主表 + 7 张关联表（含 markdown 大字段），GET /canvas 还在事务内做增量投影逐行 INSERT。

**方案**：
- 列裁剪（聚合只需要 id/status/title/关联 id）；
- 画布投影的"补缺失节点"先在内存 diff（已加载 nodeIdByEntity），仅对真正缺失的批量多行 INSERT；
- 中期：需求子图视图按 root 裁剪加载（规格本就定义了 5 种视图）；项目级"图谱版本号"（timeline 最大 id）做前端 304。

### 3.6 timeline / 列表分页

`timeline_events` 只增不删，`count(*)` + `OFFSET` 深分页双慢。**方案**：keyset 分页（`WHERE (created_at, id) < ($cursor) ORDER BY created_at DESC, id DESC LIMIT n`），响应以 `nextCursor` 替代 total（或 total 用 `reltuples` 估算）。前端时间线是无限滚动形态，天然适配。

### 3.7 数据只增不删：保留策略整体缺失

| 表 | 现状 | 建议保留策略 |
|---|---|---|
| `event_outbox` | published 行永存，补发查询越来越慢 | published 且 >7 天删除 |
| `idempotency_records` | 过期行永存（且引发 §2.1 毒化） | 过期 >1 天删除 |
| `context_snapshots` | 每次 GET context-package 都可能新增 | 每任务保留最新 + 被 changeset 引用的（有 FK，删除需过滤引用） |
| `task_versions` 等版本表 | 每次 PATCH 全量 markdown 快照 | 保留（审计价值），但给 markdown 加长度上限（§4.4）控制单条体积 |
| `timeline_events` / `audit_logs` | 永存 | 保留；量级大后按月分区（长期项） |

**落地**：进程内每小时清理 job，跑前 `pg_try_advisory_lock` 防多实例重复（与迁移锁复用同一套工具，§5.6）。

### 3.8 事件链路

- **后端**：1s 定时轮询在空闲时空转、高峰时滞后。演进见 §6.3。
- **前端**：`useEventStream.ts:55-115` 每个事件无差别 invalidate `['timeline']` + `['canvas']`，任务事件还各发一次 `getTask`。多 Agent 活跃期（正是本系统的目标场景）会形成"事件风暴 → 全量重拉"循环。**方案**：300-500ms 合并窗口批量 invalidate；事件 payload 已含 fromStatus/toStatus，可直接 `setQueriesData` 打补丁，免回查 getTask（失败再兜底 invalidate）。
- **SSE 连接内存**：`delivered: Set<string>` 随连接生命周期无限增长。事件按 `(created_at, id)` 单调推进，改记"最后已投递游标"即可 O(1)。

### 3.9 前端构建

主 chunk >500 kB（React Flow 全量进首包）。**方案**：画布页 `React.lazy` 路由级分割 + `manualChunks` 把 `@xyflow/react` 独立；登录页/列表页首屏即刻可交互。

---

## 4. 安全硬化（P1）

| # | 问题 | 证据 | 方案 |
|---|---|---|---|
| 4.1 | **开放注册 + 初始 key scopes=`*` + 全站无限流**：可达网络者可无限注册、建项目、写库 | `auth.controller.ts:17-52`；`app.ts` 无任何 rate limit | 注册加 env 开关（`REGISTRATION_OPEN=false` 时仅管理员建号）或邀请码；`express-rate-limit`：/accounts 按 IP 5/h，鉴权失败按 IP 20/min，全局写操作按 key 限速 |
| 4.2 | **compose 把 backend:3000 直接对外发布** + `POSTGRES_PASSWORD` 默认 `collab`：绕过 nginx 直连 API；.env 忘配即弱口令 | `docker-compose.yml` | backend 移除 ports（仅经 frontend 反代）或 `127.0.0.1:3000:3000`；compose 用 `${POSTGRES_PASSWORD:?must be set}` 强制显式设置 |
| 4.3 | **Webhook SSRF**：项目 admin 可注册任意 URL，后端主动 POST（可探内网元数据端点等）；多租户下项目 admin ≠ 平台管理员 | `events.controller.ts:206-233` | URL 校验：仅 http(s)、解析后拒绝回环/RFC1918/链路本地地址；可选 `WEBHOOK_ALLOWED_HOSTS` allowlist；投递加并发上限 |
| 4.4 | **内容字段无长度上限 × 全量版本快照**：markdown/description 等 zod 无 `max`，单请求 4MB × 每次 PATCH 全量快照 → 低成本存储放大 | 各 controller schema；`writeVersionSnapshot` | 统一 `markdown: z.string().max(256_000)` 级别上限；note/reason/summary 等补 `max(2000)`（顺带解决 §5.4 的 12 处裸读） |
| 4.5 | audit_logs 的 `request_id/ip/user_agent` 列从未填充（R2 P2 残留），审计链路缺关联键 | `infra.ts:132-144` | requestId 中间件（见 §6.6）统一注入，`writeAudit`/`writeTimeline` 落 `request_id` |
| 备注 | API Key 用无盐 sha256 存储：key 为 24 字节 CSPRNG 随机值，等价高熵 token，查表/彩虹攻击不可行，**可接受**；保持 key 生成熵不降级即可 | `auth.ts:23-25` | 无需改动（如引入用户自定义 token 再换 HMAC） |

---

## 5. 架构与工程（P2）

1. **单实例假设未显式化**：SSE 连接表、stream token、webhookCache、outbox 轮询器、（拟加的）鉴权缓存全在进程内存。横向扩容会出现事件互丢/重复投递/token 跨实例无效。**方案**：短中期在部署文档明确"backend 单副本"（当前规模完全合理）；确需多实例时按 §6.3 演进。
2. **Controller 巨石与跨模块 controller 互 import**：`task.controller` 928 行；`detectConflicts`/`insertIssue`/`buildContextSnapshotJson` 等业务函数住在别的 controller 文件里被跨模块引用，循环依赖风险和测试粒度受限。**方案**：不推翻现有风格，渐进抽 `modules/*/service.ts`——先把被跨模块引用的函数搬出 controller（conflict/issue/task 三处），HTTP 层只留路由+校验+装配。
3. **契约漂移无兜底**（R2 根因 #1 只修了症状）：OpenAPI 与实现有 9+ 端点漂移、分页 `sort` 参数解析后全线未实现（`http.ts:16` vs 各列表全部固定 ORDER BY）、`COMPLETION_CHECK_FAILED` 错误码从未发出。**方案**：见 §6.4，让 OpenAPI 变成单一真源而非事后文档。
4. **12 处动作端点 `req.body?.note` 裸读绕过 zod**（R2 P3 残留，无长度上限）：统一 `const noteSchema = z.object({ note: z.string().max(2000).optional() })`。
5. **可观测性为零**：无结构化日志、无 requestId、无指标端点、无慢查询记录。方案见 §6.6。
6. **迁移无并发防护**：多副本同时启动会并发执行 `runMigrations`。**方案**：`SELECT pg_advisory_lock(hashtext('collab_migrations'))` 包裹（清理 job 复用同一工具）。
7. **测试串行 37s**：`fileParallelism: false` + 固定 `collab_test` 库名。**方案**：库名带 `process.env.VITEST_POOL_ID` 后缀，开并行，CI 时间可降一半以上。
8. **嵌入式 PG 仅支持 Windows 但 README 未标注**：`embedded.ts` 写死 `windows-x64` 包与 `.exe` 后缀，Linux/macOS 开发者按 README"无需 Docker"路径首跑即失败（CI 注释里才说明真相）。**方案**：README 快速开始加平台说明；顺手把 `findBinDir` 改为按 `process.platform/arch` 解析 `@embedded-postgres/{linux-x64|darwin-arm64|...}`、可执行名去 `.exe`（该生态包本身跨平台，改动约 10 行）。
9. **`npm start` 仍用 tsx 跑生产**（Docker 已用 dist，裸机部署路径不一致）：`start` 改 `node dist/main.js`，加 `prestart: npm run build` 或文档说明。
10. **e2e 收尾进程挂起**（实测 "close timed out after 10000ms"）：harness 子进程/轮询 timer 未完全清理，CI 靠 vitest 强杀兜底。低危，有空修。

**产品层残留**（承接 R2，只列未完成项）：软锁（AC-106）前后端仍无实现——验收报告"有条件通过"的点名项，需补做或从验收范围正式移除；决策记录只有写入口无列表端点；前端列表一律 pageSize=100 无翻页；无站内通知（webhook 已可作为外部通知桥）。

---

## 6. 重点设计方案

### 6.1 迁移 008：约束与索引一揽子（半天，收益最大）

```sql
-- 并发正确性
CREATE UNIQUE INDEX uq_api_keys_hash ON api_keys(key_hash);
CREATE UNIQUE INDEX uq_agent_identities_key_name
  ON agent_identities (COALESCE(api_key_id, '00000000-0000-0000-0000-000000000000'::uuid), name);
ALTER TABLE accounts ADD CONSTRAINT uq_accounts_display_name UNIQUE (display_name);
CREATE UNIQUE INDEX uq_conflicts_open_pair ON conflicts
  (project_id, conflict_type, area_type, area_identifier, md5(task_ids::text))
  WHERE status = 'open';

-- 热路径索引
CREATE INDEX idx_issue_links_target ON issue_links(target_type, target_id);
CREATE INDEX idx_conflicts_task_ids ON conflicts USING GIN(task_ids) WHERE status IN ('open','acknowledged');
CREATE INDEX idx_context_snapshots_task ON context_snapshots(task_id, created_at DESC);
CREATE INDEX idx_test_runs_case_changeset ON test_runs(test_case_id, changeset_id, executed_at DESC);
CREATE INDEX idx_outbox_replay ON event_outbox(created_at, id);
CREATE INDEX idx_issues_project_source ON issues(project_id, source_type, status);
```

前置：存量重复数据清理脚本（agent_identities 同名合并、accounts 同名处理），先跑清理再建约束。

### 6.2 鉴权中间件重构（§2.2 + §3.1）

```
请求 → 缓存命中(keyHash, TTL 60s)? → 是：0 次 DB
                                   → 否：1 次查询完成 key+account+agent 装配：
     WITH k AS (SELECT ... FROM api_keys JOIN accounts ... WHERE key_hash=$1),
          a AS (INSERT INTO agent_identities (...) SELECT ... FROM k WHERE $2::text IS NOT NULL
                ON CONFLICT (COALESCE(api_key_id,'0000...'::uuid), name)
                DO UPDATE SET updated_at=now() RETURNING id, role)
     SELECT ... FROM k LEFT JOIN a ON true;
last_used_at 节流写（>60s 才更新）；revoke 主动清缓存。
```

### 6.3 事件层三步演进

1. **立即**：补 `(created_at,id)` 索引 + published 行清理（§3.7）+ delivered 游标化（§3.8）+ webhook 重试：利用已有但从未使用的 `event_outbox.retry_count` 列，失败行置回 pending 并 `retry_count+1`、退避 `2^n` 分钟、超 5 次置 `failed`（天然获得至少一次语义）。
2. **短期**：`writeTimeline` 里 `NOTIFY collab_events` → 轮询器改"NOTIFY 触发 + 30s 兜底轮询"，消灭 1s 空转与推送延迟。
3. **仅当需要多实例**：outbox 消费加 `FOR UPDATE SKIP LOCKED` 分片；SSE 层要么单独拆成 1 副本的事件网关服务（API 无状态多副本 + 网关单副本，改动最小），要么 Redis pub/sub。**在此之前，部署文档写明 backend 单副本约束。**

### 6.4 契约单一真源（治 R2 根因 #1）

1. `05_OPENAPI.yaml` 修正到与实现一致（补 9 个端点；`sort` 参数要么实现白名单排序要么从文档删除；错误码枚举对齐）；
2. `openapi-typescript` 生成 TS 类型 → 前端 `api/types.ts` 改为 re-export 生成物，后端各 controller 的响应装配函数标注生成类型；
3. CI 加两道门：spectral lint OpenAPI + 一个"实现路由清单 vs OpenAPI paths" diff 测试（express 路由表可枚举，20 行测试防再漂移）；
4. Python Skill 的方法映射表用同一 YAML 做离线断言（已有 55 个离线测试，加一个覆盖端点清单的即可）。

### 6.5 数据生命周期 job

进程内 `setInterval` 每小时（advisory lock 防重）：

```sql
DELETE FROM event_outbox WHERE status='published' AND published_at < now() - interval '7 days';
DELETE FROM event_outbox WHERE status='failed' AND created_at < now() - interval '30 days';
DELETE FROM idempotency_records WHERE expires_at < now() - interval '1 day';
DELETE FROM context_snapshots cs WHERE cs.created_at < now() - interval '30 days'
  AND NOT EXISTS (SELECT 1 FROM changesets c WHERE c.context_snapshot_id = cs.id)
  AND cs.id <> (SELECT id FROM context_snapshots WHERE task_id = cs.task_id ORDER BY created_at DESC LIMIT 1);
```

### 6.6 最小可观测性

- `pino` 替换 console：请求日志（method/path/status/duration/requestId/accountId，绝不落 key）；
- requestId 中间件：`X-Request-Id` 透传或生成，注入 `req`、审计、timeline（表列已备好）；
- `prom-client` `/metrics`（仅内网/basic auth）：`http_request_duration_seconds`、`pg_pool_{total,idle,waiting}`、`outbox_pending_depth`、`sse_connections`、`webhook_failures_total`；
- pg 查询包装计时，>200ms 记 warn（现有 `db.ts` 单点包一层即可）。

---

## 7. 落地路线图

**第一梯队 · 并发正确性 + 免费性能（1-2 天，全部低风险）**
- [ ] 迁移 008（§6.1）+ 存量清理脚本
- [ ] 幂等过期行抢占 upsert + 回归测试（§2.1）
- [ ] 锁序排序三处（§2.3）
- [ ] 鉴权 upsert 化 + last_used_at 节流（缓存可缓一步）
- [ ] 12 处 note/reason 裸读收敛 zod + 内容字段长度上限（§4.4）
- [ ] compose 端口收敛 + 密码强制显式（§4.2）；注册开关 + 基础限流（§4.1）
- [ ] README 嵌入式 PG 平台标注（§5.8）

**第二梯队 · 规模与体验（3-5 天）**
- [ ] context-package 并行化 + 列裁剪（§3.3）
- [ ] detectConflicts SQL 下推 + 唯一索引去重（§3.4）
- [ ] 数据生命周期 job + advisory lock 工具（§6.5，顺带迁移锁 §5.6）
- [ ] 前端事件合并窗口 + payload 直写缓存（§3.8）；画布路由级代码分割（§3.9）
- [ ] webhook 重试/死信（§6.3-1）+ SSRF 校验（§4.3）
- [ ] timeline keyset 分页（§3.6）
- [ ] escalation Issue 去重（§2.5）

**第三梯队 · 架构演进（1-2 周，按需）**
- [ ] LISTEN/NOTIFY 事件触发（§6.3-2）
- [ ] OpenAPI 单一真源 + 防漂移 CI 门（§6.4）
- [ ] 可观测性套件（§6.6）
- [ ] service 层渐进抽取（§5.2）；测试并行化（§5.7）
- [ ] 产品残留：软锁补齐或正式移出验收、决策记录读端点、列表翻页
- [ ] 嵌入式 PG 跨平台（§5.8 代码部分）；`npm start` 用 dist（§5.9）

---

## 8. 一句话结论

这套代码的**协作内核（状态机/租约/幂等/证据裁决）已经过两轮对抗评审打磨，可信度高**；本轮新发现的最高优先级问题是三个并发/生命周期缺陷（幂等键毒化、Agent 身份竞态、锁序死锁）加一组热路径索引缺口——全部可在两天内低风险修完。中期优化主线是把"每请求全量装配/全项目装载/事件全量失效"改为增量与并行，并把单实例约束显式化；长期主线是契约单一真源与可观测性，让下一轮"验证过"不再随时失效。
