# 工程化验收清单

版本：v0.5

> 声明：本清单所有条目均为交付必测项。条目中的 P0/P1 仅表示执行顺序（P1=执行顺序靠后，仍为交付必测），不表示可选或可后置。

## 1. 环境

- [ ] Docker Compose 可启动。
- [ ] 数据库迁移可执行。
- [ ] 后端 health check 正常。
- [ ] 前端页面可访问。
- [ ] 测试命令可运行。

## 2. 身份权限

- [ ] API Key 只保存哈希。
- [ ] 无效 Key 返回 401。
- [ ] Scope 不足返回 403。
- [ ] Timeline 记录 Account/API Key/Agent。
- [ ] 审计日志记录写操作。

## 3. 核心事实源

- [ ] Requirement CRUD 可用。
- [ ] Feature CRUD 可用。
- [ ] DesignDoc CRUD 可用。
- [ ] Contract CRUD + freeze 可用。
- [ ] TaskContract CRUD 可用。
- [ ] 所有文档对象支持 version。
- [ ] 版本冲突返回 409。

## 4. 工作流

- [ ] 设计可评审。
- [ ] Contract 可冻结。
- [ ] Requirement split 可统一评审 TaskContract；Task development 可作为唯一代码审核多轮提交评审。
- [ ] 任务可领取。
- [ ] 任务领取生成租约。
- [ ] 任务领取生成 ContextSnapshot。
- [ ] ChangeSet 可提交且响应无 reviewRound；不创建 target=changeset 的 ReviewRound/review 工作项。
- [ ] TestRun 可提交。
- [ ] Review 可提交。
- [ ] Task acceptance 批准事务强制检查测试和 Task development 当前批准，并原子完成 Task。

## 5. 测试和评审

- [ ] failed TestRun 自动生成 Issue。
- [ ] changes_requested Review 自动生成 Issue。
- [ ] Issue 可 resolve/verify/close。
- [ ] high/critical Issue 未关闭时任务不能 done。
- [ ] 测试用例可绑定验收标准。

## 6. Agent Context

- [ ] Context Package 包含需求、功能点、设计、契约、任务、依赖、影响范围、测试、评审、Issue。
- [ ] Context Package 返回 contextSnapshotId。
- [ ] ChangeSet 必须绑定 contextSnapshotId。
- [ ] 上下文过期能被识别。

## 7. 画布

- [ ] split 当前批准后派生 N 个 Task 时，完整投影严格为 `3 + 3N` 节点、`2 + 3N` 主边，Feature 不作为主节点。
- [ ] 六阶段前序 current-approved 后才首次派生；已派生节点遇上游 stale 时保留四态生命周期并叠加 blocked/context_stale qualifier。
- [ ] available/pending_review/approved/changes_requested 四态、active execution 正交和下游不回染均通过测试。
- [ ] 验收节点进入 `available` 前逐 Task 重算完整 Completion Gate，并同时检查 Feature/Task Issue、
      `stage:acceptance` Issue 与 open Conflict；Task done/历史回执/局部分页不能绕过。
- [ ] 红色节点可查看失败原因。
- [ ] 节点可展开/收起。
- [ ] Requirement Drawer 展示分析/设计/拆分 Revision，Feature 只作为设计产物；Task 三阶段指向同一 Task。
- [ ] 侧栏详情与 reload 深链均从同一 Canvas 投影恢复六阶段上下文。
- [ ] 阶段 Drawer 准确显示 X/Y、加载更多/错误/重试、跨页去重，禁止 Feature/首个 Task 代理目标。
- [ ] Stage/TestRun/Review/CI Issue 只进入原 Requirement/Task 阶段，不得广播到兄弟 Task。
- [ ] 分支选中态和非全部筛选态 axe serious/critical 均为 0，不使用低 ancestor opacity。
- [ ] 鼠标、Enter、Space 复用节点激活语义，Task 的 Drawer/六阶段轨道/完整分支高亮一致。
- [ ] 节点详情可查看 Markdown。
- [ ] 节点详情可查看时间线。
- [ ] 未锁定节点随新 Task 分支首次派生自动重排且公共链居中；多 Requirement 理想中点相同时保持一个泳道节距并
      稳定重物化；PATCH/保存布局锁定并在投影刷新后保留。
- [ ] `CANVAS_PROJECTION_VERSION=5`，旧 Canvas 首次读取后重物化且不再返回旧语义。

## 8. 并行协作

- [ ] 已领取任务不能被其他 Agent 同时领取。
- [ ] ImpactArea 可声明。
- [ ] 同 API/Table 冲突可检测。
- [ ] 冲突显示在任务或画布。

## 9. 幂等和审计

- [ ] 创建类接口支持 Idempotency-Key。
- [ ] 重试不会重复创建。
- [ ] 所有关键写操作写 Timeline。
- [ ] AuditLog 可查。

## 10. 全功能交付新增项（AC-105 ~ AC-108）

- [ ] Q 版小人四态动画：active execution 显示 busy、原节点失败显示 error、current approved 首次跃迁 celebrate、`available`/`pending_review` 及 stale qualifier 不庆祝、视口外暂停（AC-105）。
- [ ] 人类多人实时协作：在线用户列表互见、编辑软锁头像呈现、文档保存后另一端收到更新、节点拖拽 2 秒内 last-write-wins 同步、SSE stream token 鉴权（AC-106）。
- [ ] 测试环境子系统：环境可领取（响应不含明文凭证）、凭证一次性获取、快照可应用、租约过期自动回收回 available（AC-107）。
- [ ] 任务拆分建议：design 当前批准后领取唯一 split 工作；可靠来源返回含 goal/boundary/completionCriteria/testRequirements 的开发 Task 草案并支持多 Feature；无来源返回 409 且无 src/*/测试 Task 占位（AC-108）。

## 11. E2E（9 条场景全部必测）

- [ ] 场景 1 正常开发完成通过（执行优先级 P0）。
- [ ] 场景 2 测试失败后修复通过（执行优先级 P0）。
- [ ] 场景 3 评审打回后修复通过（执行优先级 P0）。
- [ ] 场景 4 版本冲突通过（执行优先级 P0）。
- [ ] 场景 5 上下文过期通过（执行优先级 P1，仍为交付必测）。
- [ ] 场景 6 影响范围冲突通过（执行优先级 P1，仍为交付必测）。
- [ ] 场景 7 幂等创建通过（执行优先级 P0）。
- [ ] 场景 8 多 Agent 并发领取与租约回收通过（执行优先级 P0）。
- [ ] 场景 9 人类多人实时协作通过（执行优先级 P1，仍为交付必测）。
