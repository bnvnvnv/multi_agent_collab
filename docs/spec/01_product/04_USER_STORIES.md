# 用户故事与使用场景

版本：v0.2

## 1. 人类用户故事

### US-H-001：创建需求

作为产品/研发负责人，我希望通过 Web 界面或本地 Agent 创建需求，以便后续 Agent 可以基于统一需求进行设计和开发。

验收：

- 需求有标题、概述、Markdown、验收标准；
- 需求自动进入时间线；
- 画布出现该 Requirement 的需求分析节点，未批准前不出现需求设计及下游节点。

### US-H-002：查看需求研发图谱

作为研发负责人，我希望在无限画布上看到需求分析、需求设计、任务拆分和逐 Task 的开发、测试、验收，
以便判断当前阶段、Agent 占用和对抗评审状态。

验收：

- 需求分析、需求设计、任务拆分严格一对一；
- Feature 在需求设计详情中可见但不生成主节点；
- 每个真实 Task 对应开发、测试、验收三个节点；
- Review、Issue 和打回留在原节点详情；
- 节点颜色表达状态；
- 点击节点可查看详情。

### US-H-003：评审设计

作为架构师，我希望评审 Agent 或开发者提交的设计文档，并提出修改意见或通过，以便控制设计质量。

验收：

- 评审绑定设计版本；
- 打回后节点统一变红（changes_requested 为红色，见 04_STATUS_MACHINES.md 颜色映射）；
- 通过后契约可冻结。

### US-H-004：查看失败原因

作为开发负责人，我希望点击红色任务节点查看测试失败、评审失败和阻塞原因，以便安排 Agent 修复。

验收：

- 红色节点可显示 Issue；
- Issue 有复现方式；
- Issue 关联 ChangeSet 和 TestRun。

### US-H-005：需求评审与打回

作为需求评审人（人类或评审 Agent），我希望对提交评审的需求提出 changes_requested 并附评审意见，以便需求在进入设计前达到质量要求。

验收：

- 需求提交评审后进入 submitted_for_review；
- 评审人可提出 changes_requested，需求经 changes_requested 回到 draft；
- 需求提出人可以看到评审意见，并根据意见修改后重新提交评审；
- 评审通过（approved）后需求进入 ready_for_design；
- 打回与通过均写入时间线；打回只把原需求分析节点显示为红色，不生成新的打回节点。

## 2. Agent 用户故事

### US-A-001：上传需求

作为需求分析 Agent，我希望在和用户澄清需求后调用接口创建需求，以便其他 Agents 能读取需求。

验收：

- 调用 create_requirement 成功；
- 返回 requirementId；
- 需求状态为 draft 或 ready_for_design；
- 时间线记录 Agent 身份。

### US-A-002：编写设计

作为设计 Agent，我希望读取需求和代码仓库信息，生成设计文档和接口契约，以便开发 Agent 按契约实现。

验收：

- Agent 能调用 context 接口；
- 设计文档保存 Markdown 和 JSON；
- API/Data Contract 可单独查询；
- Feature 作为版本化设计产物保存并绑定验收标准；
- Requirement design 阶段可提交评审，只有当前批准后才开放任务拆分。

### US-A-003：拆分任务

作为任务拆分 Agent，我希望基于设计生成多个任务契约，以便开发 Agent 并行领取。

验收：

- 每个任务有目标、边界、影响范围、依赖和验收方式；
- 每个任务明确覆盖哪些 Feature；
- 系统能检查冲突；
- Requirement split 阶段批准后，任务代码编写节点才派生并可领取。

### US-A-004：领取任务并开发

作为开发 Agent，我希望领取可开发任务并获得完整 Context Package，以便本地开发不会偏离需求。

验收：

- 任务被锁定或租约绑定；
- 返回上下文快照；
- Agent 可提交 ChangeSet；
- 系统能检查上下文是否过期。

### US-A-005：测试任务

作为测试 Agent，我希望基于需求、设计、任务和 ChangeSet 创建测试用例并提交执行结果，以便系统判断任务是否通过。

验收：

- 测试用例绑定验收标准；
- 每个 Task 只有一个测试节点，节点内可以包含多个 TestCase；
- 测试执行绑定 ChangeSet；
- 失败时生成 Issue；
- 通过时可用于任务完成判断。

### US-A-006：处理失败

作为开发 Agent，我希望查询失败测试和评审意见，并提交新的 ChangeSet 修复，以便任务最终完成。

验收：

- Agent 能获取 failed tests；
- 新 ChangeSet 能关联旧 Issue；
- Issue 可从 resolved 进入 verified；
- 全部通过后任务完成。

## 3. 管理场景

### SCN-001：多 Agent 并行开发一个需求

1. 需求 Agent 创建需求。
2. 独立评审人批准需求分析。
3. 设计 Agent 完成方案、契约和 3 个 Feature 产物，独立评审人批准需求设计。
4. 任务 Agent 创建 8 个 Task 并声明 Feature 覆盖与验收标准，独立评审人批准任务拆分。
5. 3 个开发 Agent 并行领取不同 Task，提交 ChangeSet 和 development 评审。
6. development 批准后，测试 Agent 在每个 Task 的单一测试节点内执行多个用例并提交 verification 评审。
7. 有一个 Task 测试失败，仍停留在原测试节点并显示审核不通过。
8. 新 Agent 领取原测试节点，协调开发修复并重提，不生成返工节点。
9. verification 批准后逐 Task 验收并提交 acceptance 评审。
10. 所有 Task acceptance 当前批准并完成，Requirement 完成。

### SCN-002：设计变更影响开发任务

1. 设计冻结后，开发 Agent 已领取任务。
2. 用户提出新要求，需要修改 API Contract。
3. 系统创建 Change Request。
4. 系统分析影响任务。
5. 相关任务上下文标记为过期。
6. Agent 必须重新获取 Context Package。
