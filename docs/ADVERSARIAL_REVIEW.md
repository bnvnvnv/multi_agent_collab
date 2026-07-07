# 对抗审核汇总报告（R1）

> 第二轮对抗审核（五维、含本轮修复核查表与统一路线图）见 `ADVERSARIAL_REVIEW_R2.md`。

日期：2026-07-07
方式：四个独立对抗性评审代理（协作逻辑 / 流程闭环 / 界面交互 / 视觉审美），以实现代码为准逐项验证设计文档承诺。

## 总体结论

单对象一致性工程（状态机、乐观锁、幂等框架、时间线 actor 三元组、错误/加载态处理）质量扎实；**缺陷集中在跨对象、跨时间、跨身份的协作闭环上**——恰是系统卖点所在。按当前状态投入 3~5 人 × 各 2 Agent 的真实团队，最先崩的是租约生命周期（数天内确定性发生），其次是打回循环与自审绕过，慢性病是冲突检测的假安全感。

## P0：阻断级缺陷（必须修，修复优先级排序）

| # | 缺陷 | 证据 | 修复 |
|---|------|------|------|
| 1 | **租约过期任务永久卡死**：过期后 status 仍 claimed/in_progress，claim 恒 409，heartbeat 抛 LEASE_EXPIRED，release 因无活跃租约被拒 | task.controller.ts:67-75,470-474,571-573,647-650；无任何 sweeper | claim 路径上：无活跃租约且状态 claimed/in_progress → 先执行过期释放（回 ready、清 assignee、写 task.lease_expired 事件）再允许领取；heartbeat/release 同理容忍过期态 |
| 2 | **blocked 进得去出不来**：test run blocked→任务 blocked，无 unblock 端点，连带把 feature/requirement 永久钉在 problem | state-machine.ts 有 unblock 命令但无路由 | 新增 POST /tasks/{id}/unblock（恢复 previous_status） |
| 3 | **context_stale 进得去出不来**：CR accept 置 stale 后无 refresh 端点，changeset 提交被 CONTEXT_STALE 拒，任务死锁 | change-request.controller.ts:316-339；无 refresh 路由 | 新增 POST /tasks/{id}/context/refresh（重新生成 snapshot、恢复 previous_status） |
| 4 | **设计文档无 freeze 端点**：approved→frozen 不可达 → CR 对设计永远 no-op；契约无 submit-review/修改端点，CR implement 后契约永久困死在 reviewing | design/contract controller 路由穷举 | 补 POST /design-docs/{id}/freeze、POST /contracts/{id}/submit-review、PATCH /contracts/{id}（change_pending/changes_requested 可改）；CR implement 后衔接重评审路径 |
| 5 | **幂等键不含 URL**：同 key 同 body 跨 taskId 重放 claim 返回第一个任务的租约 | infra.ts:21 request_hash 只哈希 body | request_hash 纳入 method+path；幂等记录写入与业务同事务 |
| 6 | **required 测试空集绕过 complete**：任务零 required 用例 + 评审 approved 即 passed→done | delivery-status.ts cases.every 空真 | complete 裁决要求至少一条关联 test_run passed（或显式声明免测并落时间线） |
| 7 | **前端可看不可动**：界面无 submit-review/approve/claim 等任何流转按钮，也未声明"状态由 Agent 推进"定位 | DetailDrawer.tsx 仅编辑按钮 | 按实体状态渲染合法动作按钮（调既有后端端点）+ 定位说明文案 |
| 8 | **前端"为什么红"断链**：test_run/review/issue 详情无处可看 | client.ts isEditableEntity 只认 4 类 | 抽屉支持 test_run 日志/review 意见/issue 详情；任务抽屉加"关联问题/最近测试"区块 |
| 9 | **画布搜索/过滤/聚焦零实现**（规范三处承诺） | 全 frontend 无 search/filter 代码 | 全局搜索+节点定位居中；侧栏状态过滤（只看红色） |

## P1：严重缺陷（应修）

- 直接 PATCH 需求/设计不触发 context_stale 传播（只有 CR 流程触发）；任务创建不校验上游需求状态 → 修：PATCH 事务内复用 stale 标记逻辑
- ChangeSet 超范围只告警不阻断，激励反向（少声明影响范围反而少麻烦）→ 修：默认阻断，可显式 override 并落时间线
- context snapshot 不含上游版本号（requirement/design/contract version），答不了"基于哪版开发" → 修：claim 时快照落全上游版本
- 打回循环无次数上限 → 修：supersede/verify_fail 计数超 3 自动 block + 建 coordinator Issue
- complete 不校验调用者是否租约持有人；不检查 depends_on 全 done、活跃 conflict
- 交付期状态由 recomputeDeliveryStatus 裸 UPDATE 绕过状态机（passed↔test_failed 可反复洗白）→ 修：recompute 限定合法转移集合
- reopen 不作废旧 ChangeSet/证据链，读路径误导协调者 → 修：reopen 时旧活跃 ChangeSet 置 superseded
- feature 无 deprecate/人工验收端点（verifying→done 跳过人工环节）；requirement 无 archive/clarify 端点
- 需求软删不处理子树（features/tasks 原样存活可继续 complete）
- 软锁（"XX 正在编辑"）规范已定义、前端后端均未实现
- 前端空状态/新手引导缺失（window.prompt 建项目）；拖拽保存失败静默
- 审计缺口：UPDATE 只落 account 单列丢 agent 维度；鉴权失败不落 audit_logs

## P2：接受的已知限制（文档如实降级，不修）

- 自审禁令防呆不防骗：单人多账户可绕过（无技术锚点可验证评审独立性）→ 在 05_AGENT_GUARDRAILS 如实声明，可选增强：review 强制附 checkout commit sha
- 冲突检测为自报字符串匹配：跨类型/语义冲突原理性覆盖不了 → 文档声明为"辅助提示而非安全保证"；可增量做 api key 归一化
- 拆分/复杂度公式为关键词启发式：可保留但 recommended-tasks 排序应允许人工覆盖
- CI 状态链（ci_running 等）预留但无 CI 集成：文档标注"预留"

## 视觉（当前 5.5/10，到 8 分三件事）

1. 暖色降饱和（红橙黄 S 统一 65-75%、L 55±3），状态文字用加深变体；节点 2px 状态色全描边改中性边+左侧 3px 状态条（防圣诞树）
2. 重画小人 SVG：加 1.5px 描边/眼睛高光/腮红/带檐安全帽/可见的手；busy 动画 0.34s linear→0.55s ease-in-out；celebrate 手臂加弹性过渡
3. 角色走出画布（登录页/空状态放大号小人）；10/11px 中文提到 12px；body line-height 1.6；tabular-nums

界面交互 P2：409 冲突面板"重新应用"实为覆盖需改文案+二次确认；时间线 eventType 中文化可点击；键盘 Enter 打开抽屉/Esc 关抽屉；连线颜色图例。
