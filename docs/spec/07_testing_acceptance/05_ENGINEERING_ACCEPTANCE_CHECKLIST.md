# 工程化验收清单

版本：v0.3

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

- [ ] 单需求画布展示节点和边。
- [ ] 节点颜色和状态一致。
- [ ] 红色节点可查看失败原因。
- [ ] 节点可展开/收起。
- [ ] 节点详情可查看 Markdown。
- [ ] 节点详情可查看时间线。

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

- [ ] Q 版小人四态动画：in_progress 显示 busy、test_failed/review_failed 显示 error、done 瞬间 celebrate 后回 idle、视口外暂停（AC-105）。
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
