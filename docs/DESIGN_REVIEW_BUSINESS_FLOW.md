# 设计评审 · 业务流程与交互模式（R3 主篇）

日期：2026-07-09
定位：**先设计后实现**——本篇评审整体业务设计、交互模式与流程逻辑；代码实现层的问题（并发/索引/安全/工程）见姊妹篇 `CODE_REVIEW_R3_OPTIMIZATION.md`。

> **决策更新（2026-07-09 评审后）**：产品负责人已对本篇三个议题拍板——①评审隔离粒度放宽到 Agent 级（§1.1 按此执行，护栏一律改统一判定函数）；②人工验收不设强卡点，自动 done 保留，但补齐可审核/可回溯/可重做三性（§3.1 的"verifying 停 + accept 命令"方案作废，改为 done 事件附证据摘要 + reopen 命令）；③工作分配采用**统一任务池**模型（开发/评审/测试/设计/拆分/分诊皆为可领取工作项，领取只发最小上下文 + 工种提示词），取代 §2.1/§2.2 的分散补齐方案。落地设计见 `UI_REDESIGN_PLAN.md` §0 与 §9。
方式：按两条主旅程全流程走查（Agent 旅程：发现任务→领取→取上下文→开发→提交→等反馈→返工/完成；人类旅程：建需求→组织拆分→冻结契约→过程监督→治理审批→验收），每条缺陷均以代码/接口证据落实，非纸面推演。

---

## 0. 结论概览：三条设计主线缺陷

系统对"AI Agent 会作弊、会死掉、会基于过期上下文干活"的洞察是对的，护栏思路（证据裁决、自审禁止、租约、上下文版本）方向正确。但走查发现三条**设计层主线问题**，它们不是实现 bug，代码写得再好也会让整体使用效果打折：

| # | 主线缺陷 | 一句话 |
|---|---|---|
| 1 | **信任模型粒度错位、强度倒挂** | 一刀切按"账户"隔离，单账户多 Agent（最典型形态）走不通核心闭环；而杀伤面最大的治理流程（CR 接受→解冻契约→全量 stale）反而零护栏 |
| 2 | **"多 Agent 并行"缺并行原语** | 无原子领取（惊群）、评审/测试 Agent 无工作队列、Skill 只能分钟级轮询——并行规模越大摩擦越大 |
| 3 | **人工环节被系统性架空** | 需求/功能点自动 done（无人签收）、人工暂停无入口、前端零创建入口（冷启动断裂）、stale 全量打击造成"狼来了" |

---

## 1. 信任与身份模型

### 1.1 [设计 P0] 单账户多 Agent 走不通核心闭环

**证据**：所有"不能给自己发绿灯"护栏均按 actor 三元组 **OR 匹配**判定——账户相同即拒：
- 任务契约 approve：`task.controller.ts:522-525`
- ChangeSet 评审：`review.controller.ts:55-66`
- TestRun 回报：`testing.controller.ts:200-204`
- CI 回报：`ci.controller.ts:204-209`
- Issue 验证：`issue.controller.ts:225`

而系统的身份设计明确支持"一个账户/一个 Key 挂多个 Agent，身份与凭证分离"（`11_AGENT_IDENTITY`），Agent 有 developer/tester/reviewer 角色语义，seed 与 README 快速开始都只有一个账户。

**走查结果**：单人 + 多 Agent（developer-agent 写码、reviewer-agent 评审、tester-agent 跑测试）——这是本系统最典型的目标形态——在评审、测试回报、CI 回报三个环节全部 `SELF_REVIEW_FORBIDDEN`。唯一出路是注册第二个账户，而第二个账户实际仍是同一个人控制：**护栏挡住了全部正常流程，却防不住有意作弊的人**（注册接口还是开放的）。

**设计方案**：把"评审隔离粒度"做成项目级配置：

```
projects.review_isolation: 'account' | 'api_key' | 'agent'   -- 默认 'agent'
```

- `agent` 档：不同 Agent 身份即视为独立评审主体（现实类比：同一组织的 CI 机器人可以校验员工的 PR）。actor 三元组本就全量落审计与 timeline，粒度放松由可追溯性兜底；
- 团队部署要求更强隔离时切 `account` 档（即现行为）；
- 所有五处护栏改为读取该配置的统一判定函数（现在五处各写一遍，也顺带收敛实现）。

### 1.2 [设计 P0] 治理动作强度与风险倒挂：CR 全流程零护栏

**证据**：`change-request.controller.ts` 全文件无任何自审判定（grep selfReview = 0 处）；analyze/accept/implement 仅要求 key scope + 项目 `write` 角色。而 accept 的直接后果（`change-request.controller.ts:276-300` 起）是：受影响冻结契约/设计 → `change_pending`（冻结实质解除）+ 下游进行中任务**全量 context_stale**（开发全部停摆）。

对比：给一条测试用例回报结果都有三元组护栏，而"解除契约冻结 + 打停全项目开发"这一**系统内杀伤面最大的动作**，任何 developer（人或 Agent）可以对自己提的 CR 一路 analyze→accept→implement 走完。"冻结后的 Contract 不允许直接修改，必须走 Change Request"（AGENTS.md §2）的治理承诺，实际强度是零。

**配套问题——角色体系有名无实**：`auth.ts:107` 定义了六种角色（viewer/tester/reviewer/developer/maintainer/owner），但映射只有 read=1 / write=2 / admin=3 三档，tester/reviewer/developer 完全等价。契约 freeze、CR accept/implement、冲突 resolve 全部只要 write。角色的语义表达力被浪费，"reviewer"没有任何专属权力。

**设计方案**：
1. CR 加自审护栏：提出人（created_by 三元组）不得 accept；
2. 权限档位加 `govern`（=3，maintainer 及以上）：`contract.freeze`、`change_request.accept/implement`、`requirement/feature 的 accept 验收`（见 §3.1）走 govern 档；`conflict.resolve` 至少留在 write 但落 note 必填；
3. 长期：把六角色映射成动作粒度矩阵（reviewer 才能出 approve 结论等），配置内聚在一处判定函数。

### 1.3 [设计 P1] 契约"任务锁定版本"与"快照版本"双真源

**证据**：任务创建时 `task_contract_links.contract_version` 锁定"本任务按契约 v3 实现"（`task.controller.ts:271-283`）；但 claim/refresh 生成的上下文快照 `contractVersions` 记录的是**当时的当前版本**（`buildContextSnapshotJson` 直接读 `c.version`），提交 ChangeSet 的版本校验也按快照比对当前版本。

**后果**：任务契约声明按 v3 实现、领取时契约已升到 v4 → 快照记 v4、校验按 v4 通过——任务契约的版本锁定语义没有贯穿到提交门，"锁定版本"实际只剩展示作用。反过来若希望"永远按最新契约"，那链接锁定版本就是误导信息。两个真源并存，语义未定义。

**设计方案**：明确一个语义——建议以链接锁定版本为准：快照按 `linked_version` 生成；claim 时若 `current > linked` 在响应中给 warning（"契约已升级至 v4，任务契约仍锁定 v3，请先经任务契约评审升级链接"），并提供 PATCH 链接版本的入口（走任务契约的 changes_requested 循环）。

---

## 2. 多 Agent 并行调度：核心交互原语缺失

### 2.1 [设计 P1] 惊群领取：无原子 claim-next

**证据**：`GET /agent/tasks/claimable`、`/agent/recommended-tasks` 对所有 Agent 返回**相同排序**（priority_score DESC, created_at），claim 是独立第二步。

**走查**：N 个 Agent 同时空闲 → 同时拉列表 → 全部去 claim 第一名 → 1 成功、N-1 个 409 `TASK_ALREADY_CLAIMED` → 再抢第二名……最坏 O(N²) 次冲突请求。Agent 数上到两位数后，"领任务"本身成为主要摩擦与日志噪音来源；Skill 客户端还会对 409 做退避，进一步拉长空转。

**设计方案**：补服务端原子分配接口，一次调用完成"选-领-取上下文"：

```
POST /agent/tasks/claim-next   body: { projectId, leaseMinutes?, capabilities? }
→ 200 { task, leaseId, contextSnapshotId, expiresAt } | 204 无可领任务
```

实现要点：在 claimable 条件上 `ORDER BY 推荐序 FOR UPDATE SKIP LOCKED LIMIT 1`（跳过并发竞争行，天然免惊群），复用现有 claim 事务体。这是任务队列系统的标准形态，也顺带消除"列表与领取之间的状态漂移"（列表看到能领、点进去已被领）。

### 2.2 [设计 P1] 工作队列不对称：CI 有队列，评审/测试 Agent 没有

**证据**：CI Runner 有 `GET /ci/pending`，验收 Runner 有 `GET /acceptance/pending`（`ci.controller.ts`），但**评审 Agent 没有 `/reviews/pending`**、测试 Agent 没有等价队列。评审 Agent 想发现"哪些 ChangeSet 等我评"只能：列任务过滤 `status=code_reviewing` → 逐个拉活跃 ChangeSet → 自行排除自己提交的。三步拼装、每步分页，且没有"排除自己"的服务端语义。

**设计方案**：对称补齐（均排除请求者按隔离粒度不可评审的对象）：

```
GET /reviews/pending?projectId=     → code_reviewing 态任务的活跃 ChangeSet 队列
GET /testing/pending?projectId=     → testing 态任务中 required 用例缺最新 passed run 的清单
```

复用 `/ci/pending` 的实现骨架，各约 60 行。评审/测试 Agent 的主循环从"翻列表拼装"变成"取队列头"。

### 2.3 [设计 P1] 反馈通道只有轮询：分钟级延迟 × Agent 数的读放大

**证据**：Skill 的打回感知协议是指数退避轮询（`polling.py`：30s→1m→2m→4m→5min 封顶）；SSE 只服务浏览器（stream token 换取流程为 EventSource 设计），Skill/Agent 侧不消费。

**走查**：评审结论出来后，Agent 平均要过半个轮询周期（最长 2.5 分钟）才感知；等待期间每个 Agent 持续空轮询 `next-actions`/`get_task`——这将成为后端读负载的主要成分（Agent 生命周期的大部分时间在"等"）。多 Agent 并行的实时性卖点在 Agent 侧不成立。

**设计方案**（按改造成本分级）：
1. **long-poll（推荐先做）**：`GET /agent/tasks/{id}/next-actions?waitSeconds=55`——状态未变则服务端挂起，事件到达（outbox 已有）或超时才返回。Skill 侧仅把轮询间隔改为 waitSeconds，反馈延迟秒级、请求量降一个量级；
2. Skill 支持 SSE 订阅（复用现有 stream token + Last-Event-ID 补发，Python 端 stdlib 可实现）；
3. Webhook 桥已具备（Phase 13），文档给出"Agent 框架接收 webhook 唤醒"的参考拓扑。

### 2.4 [设计 P2] Issue 无认领原语

Issue 自动落 owner（打回时默认 assignee），但无 `claim`/转派端点：修复 Agent 从 `/agent/issues/open` 看到无主 Issue 后没有原子认领，多 Agent 修复同一 Issue 会撞车（且系统无从记录"谁在修"——`start_fixing` 只改状态不改 owner）。补 `POST /issues/{id}/claim`（CAS：owner 为空才可认领）与 `POST /issues/{id}/assign`（write）。

---

## 3. 人工环节与生命周期

### 3.1 [设计 P0] 验收环节被自动推导吃掉："done 无人签收"

**证据**：`upstream-status.ts:113/176`——功能点/需求的任务全部 done 时**服务端直接推导为 done**；状态机里 `feature: verifying --accept--> done`、`requirement: verifying --complete--> done` 的人工验收命令成为死代码（R2 §3.1 P3 提过"规格内部打架"，但一直按实现优先处理，未当作流程缺陷）。

**业务含义**：Agent 干完活，需求**自动关闭**，产品/协调者没有签收动作；timeline 里需求完成的 actor 是 `server_recompute`。对一个以"验收闭环"为卖点的系统，最顶层的验收恰恰没有人类环节——任务级有 complete 裁决（证据齐全才能 done），但"任务都绿"不等于"需求达成"（集成效果、体验、遗漏场景只有人能判断）。done 的语义贬值还会级联：需求 done 后 feature 无 reopen 命令（`done: {}`），要翻案只能从任务 reopen 倒灌推导。

**设计方案**：
- 推导到 `verifying` 为止（去掉 `every done → done` 分支），`feature.accept` / `requirement.complete` 恢复为人工命令（govern 档，见 §1.2），落 timeline 记录验收人；
- 全自动化场景（纯 Agent 流水线）给项目级开关 `auto_accept: true` 保留现行为——把"是否要人签收"变成显式的项目决策，而不是隐式的实现行为。

### 3.2 [设计 P1] 上下文过期全量打击 → "stale 疲劳"

**证据**：`requirement.controller.ts:231-247`（PATCH **任意字段**无条件对全部下游进行中任务 `markTasksContextStale`）；design 同理；CR accept 亦然。

**走查**：PM 修一个需求标题错别字 → 5 个进行中任务全部 `context_stale`、快照全失效 → 5 个 Agent 各自中断、refresh-context、重新确认后恢复。变更的实质影响为零，流程代价是全量停摆。可预见的行为演化：Agent（或其操作者）学会**无脑立刻 refresh**，"上下文确认"退化为仪式动作——版本校验的严肃性被自己稀释（狼来了效应）。

**设计方案**：
1. **影响分级**：只有实质内容字段（markdown / structuredJson / 契约 schema）变更才触发 stale；title/summary/priority 等元数据变更只发 timeline + SSE 事件；
2. **refresh 给 diff**：`context/refresh` 响应附"自你的快照以来变了什么"（版本号对照 + 变更对象清单，数据都在版本表里），让"重新确认"有信息可确认；
3. 进阶（可后置）：两档 stale——上游文档内容变更为"软 stale"（提交时给评审人带警告，不阻断），契约版本变更才"硬 stale"（阻断提交）。

### 3.3 [设计 P1] 冷启动断裂：人类只能建需求，此后必须离开界面

**证据**：前端创建类入口盘点（grep 实锤）：仅 `createProject`、`createRequirement`；功能点、设计、契约、任务、CR、拆分建议（suggest-split）在前端**零入口**。

**走查**：新用户（人类 PM）建完项目和第一条需求后，界面上没有任何下一步可做——拆功能点、建设计、冻结契约、建任务全部要求切换到 API/Agent。这可以是有意的 Agent-first 定位，但当前连"下一步该让 Agent 做什么"的引导都没有，新用户旅程在第二步终止。

**设计方案**（不必做全套 CRUD）：
- 需求详情/列表页给"下一步"引导卡：展示可复制的 Skill 调用片段（拆分→建任务的标准指令），或一键触发 `suggest-split` 并把草案列表展示出来（接口已存在，纯前端消费）；
- 治理页补 CR 创建表单（人类发起变更是常态动作，现在人类连 CR 都发不了，只能审批 Agent 发的）。

### 3.4 [设计 P2] 人工暂停无入口

状态机定义了 `block` 命令（任意活跃态→blocked），但全后端**没有人工 block 端点**（grep 实锤：只有 escalation 自动 block 与 unblock 端点）。协调者遇到"需求可能要变，先都停一停"只能借道 CR（重量级）或干等。补 `POST /tasks/{id}/block`（reason 必填，write 档）+ ActionBar 按钮，语义已在状态机里，实现是薄封装。

### 3.5 [设计 P2] 画布投影只加不减

增量投影补缺失节点（R2 P0-5 修复），但实体软删除后画布节点无清理路径，长期运行画布上累积"幽灵节点"。GET /canvas 装配时过滤已删实体并顺带软删对应节点/边即可闭合。

---

## 4. 证据链完整性（信任模型的另一半）

### 4.1 [设计 P1] 变更内容自报：越界/冲突检测建立在"自觉申报"上

**证据**：ChangeSet 的 `changedFiles/changedAreas/diffSummary` 全部自报；系统不接 git，commit sha 不验证存在性。越界检测（out_of_scope 409）与影响范围冲突检测的输入都是自报数据——**少报 changedAreas 即可绕过越界门**，两个卖点级检测的有效性以诚实申报为前提。CI/机器验收绑定 sha 只证明"这份代码测试通过"，不证明"申报的影响范围与实际改动一致"。

**设计方案**（分级，成本递增）：
1. **CI 对账（推荐，改动极小）**：CI Runner 本就 checkout 了代码——回报时附 `git diff --name-only <base>` 实际文件清单，服务端与自报 `changedFiles` 对账，缺报即落 `out_of_scope` 冲突 + 告警（复用现有机制）。自报从"唯一事实"降级为"待验证声明"；
2. 中期：接 PR provider（GitHub/GitLab webhook）直接拉真实 diff，changedFiles 变服务端派生数据；
3. `pull_request_records` 已存 URL，前端"为什么红"区块可先把 PR 链接展示出来供人工抽查（纯消费已有数据）。

### 4.2 [设计 P2] 完成门的"最低标准"由被验收方自定

**证据**：test_cases 由任意 write 成员创建、`is_required` 自定（`testing.controller.ts` test-cases POST）；任务契约的 `testRequirements`（文本数组）与实际用例清单**无对账**——complete 裁决只检查"已建 required 用例全 passed"，不检查"契约要求的测试都建了用例"。assignee 可以只建一条琐碎用例并让它通过（TestRun 有自审护栏，但换个 Agent 跑一条琐碎用例并不难）。

**设计方案**：
- 轻量（先做）：complete 裁决与 approve 响应中附 `testRequirements vs testCases` 对照清单，把"覆盖是否足够"显式交给评审人裁断（信息透明化，不加流程）；
- 加严（可选，项目开关）：任务契约评审时用例清单一并评审（用例先建后审），审过后 `is_required` 的修改要求 reviewer/maintainer。

### 4.3 [备注] 默认信任档位偏松

`ci_required`、`machine_acceptance_required` 均默认关闭——默认项目里测试证据实质自报（4.2）+ 评审是唯一硬门。作为演示默认合理；部署指南应把"团队生产 = 双开"写成推荐默认，并在项目创建响应/前端给出提示。

---

## 5. 次要观察（记录在案）

| # | 观察 | 建议 |
|---|---|---|
| 5.1 | 评审/测试并行进度在任务状态上只能显示一维（推导优先级取一），`code_reviewing` 时测试进展不可见 | 任务详情/节点响应附 `parallel: { reviewStatus, testSummary }`，前端双徽标 |
| 5.2 | requirement 进入 developing 后无"叫停重议"命令（只能 block 或 CR） | 可接受；在协作协议文档写明"中途变更一律走 CR" |
| 5.3 | 任务 `estimated_hours/priority_score` 参与推荐排序但无写入口（拆分建议落库时带出，人工建任务无法设置） | PATCH 任务契约字段放开这两列 |
| 5.4 | 决策记录（decision_records）只有写入口，上下文包固定取最近 20 条，无按对象关联 | 补 `decision_links` 或至少 `GET /decisions?projectId` 列表 |
| 5.5 | 在线列表（presence）只反映 SSE 连接（浏览器用户），HTTP 轮询的 Agent 永远"不在线"——画布在线区呈现的是"观众列表"而非"工作中的 Agent" | 以租约/近期 API 活动派生"活跃 Agent"视图，比连接态更符合业务语义 |

---

## 6. 与实现层报告的合并路线图

**设计层第一梯队（改动小、解锁大，建议与实现层第一梯队同批做）**
- [ ] 评审隔离粒度配置（默认 agent 档）——解锁单账户多 Agent 闭环（§1.1）
- [ ] CR accept 自审护栏 + freeze/CR/验收动作升 govern 档（§1.2）
- [ ] 恢复需求/功能点人工验收（推导停在 verifying + accept 命令 + auto_accept 开关）（§3.1）
- [ ] stale 影响分级（内容字段才 stale）+ refresh 响应带 diff（§3.2）
- [ ] `claim-next` 原子领取（§2.1）
- [ ] 人工 block 端点 + 前端按钮（§3.4）

**设计层第二梯队**
- [ ] `/reviews/pending`、`/testing/pending` 工作队列（§2.2）
- [ ] next-actions long-poll（§2.3-1）
- [ ] CI diff 对账（§4.1-1）+ complete 响应附用例覆盖对照（§4.2）
- [ ] Issue claim/assign（§2.4）
- [ ] 前端"下一步"引导 + CR 创建表单（§3.3）
- [ ] 契约版本双真源统一（§1.3）

**设计层第三梯队**
- [ ] Skill SSE 订阅（§2.3-2）；PR provider 集成（§4.1-2）
- [ ] 角色-动作权限矩阵（§1.2-3）；用例冻结流程开关（§4.2）
- [ ] 活跃 Agent 视图替代连接态 presence（§5.5）

---

## 7. 一句话结论

实现质量不是这套系统的短板，**设计上的信任粒度与并行原语才是**：把"评审隔离"从账户级放宽为可配置的 Agent 级、给治理动作补上真正的门槛、把领取/队列/通知三个并行原语补齐、让人类在验收与暂停两个关键点重新入环——这四组改动决定了系统在真实多 Agent 场景下"能不能顺畅跑起来"，优先级应排在所有代码级优化之前。
