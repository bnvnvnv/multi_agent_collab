# 工程化验收清单

版本：v0.4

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
- [ ] 任务可提交评审。
- [ ] 任务可领取。
- [ ] 任务领取生成租约。
- [ ] 任务领取生成 ContextSnapshot。
- [ ] ChangeSet 可提交。
- [ ] TestRun 可提交。
- [ ] Review 可提交。
- [ ] complete task 强制检查测试和评审。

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

- [ ] N 个 Feature 的单需求画布严格为 `1 + 4N` 节点、`4N` 主边且无 `design_phase`/Task 事实节点。
- [ ] Feature/development/verification/acceptance 仅 current approved 完成；ready/open/stale/打回和下游
      不回染均通过测试。
- [ ] Acceptance ready 逐 Task 重算完整 Completion Gate，并同时检查 Feature/Task Issue、
      `stage:acceptance` Issue 与 open Conflict；Task done/历史回执/局部分页不能绕过。
- [ ] 红色节点可查看失败原因。
- [ ] 节点可展开/收起。
- [ ] Requirement Drawer 逐 Feature 展示 Design Gate 和真实评审入口。
- [ ] 侧栏详情与 reload 深链均从同一 Canvas 投影恢复 Design Gate。
- [ ] 阶段 Drawer 分页聚合 Feature 全部 Agent 工作项/证据，准确显示 X/Y、加载更多/错误/重试、跨页去重，
      禁止首个 Task 或当前页代理全量。
- [ ] Stage/TestRun/Review/CI Issue 只进入原阶段；Requirement Review Issue 只进根节点，DesignDoc/Contract
      Review Issue 只进关联 Feature Design Gate，且不得经 Task 上下文广播。
- [ ] 分支选中态和非全部筛选态 axe serious/critical 均为 0，不使用低 ancestor opacity。
- [ ] 鼠标、Enter、Space 复用节点激活语义，Feature 的 Drawer/阶段轨道/完整分支高亮一致。
- [ ] 节点详情可查看 Markdown。
- [ ] 节点详情可查看时间线。
- [ ] 未锁定节点随新增 Feature 自动重排且根居中；多 Requirement 理想根中点相同时保持一个泳道节距并
      稳定重物化；PATCH/保存布局锁定并在投影刷新后保留。
- [ ] `CANVAS_PROJECTION_VERSION=3`，旧 Canvas 首次读取后重物化且不再返回旧语义。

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

- [ ] Q 版小人四态动画：阶段工作显示 busy、原节点失败显示 error、current approved 首次跃迁 celebrate、ready/open/stale 不庆祝、视口外暂停（AC-105）。
- [ ] 人类多人实时协作：在线用户列表互见、编辑软锁头像呈现、文档保存后另一端收到更新、节点拖拽 2 秒内 last-write-wins 同步、SSE stream token 鉴权（AC-106）。
- [ ] 测试环境子系统：环境可领取（响应不含明文凭证）、凭证一次性获取、快照可应用、租约过期自动回收回 available（AC-107）。
- [ ] 任务拆分建议：对已批准设计文档请求拆分建议，返回含 goal/boundary/completionCriteria 的任务草案列表（AC-108）。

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
