# 工程化验收标准

版本：v0.4

> 声明：本系统一次交付完整端到端系统，全部 AC（AC-001 ~ AC-108）均为交付必测项。P0/P1 标签仅表示测试执行的优先顺序，不表示任何验收项可选、可裁剪或可后置。

## 1. P0 功能验收（执行优先级 P0，交付必测）

### AC-001 API Key 鉴权

验收条件：

- 无 Authorization 请求返回 401；
- 无效 Key 返回 401；
- Scope 不足返回 403；
- 有效 Key 可执行授权操作；
- API Key 原文不入库。

### AC-002 创建需求

验收条件：

- Agent 可创建需求；
- 需求包含 Markdown 和 structured_json；
- 需求有 version；
- 创建后生成 TimelineEvent；
- 创建后画布只有需求分析节点；
- analysis 未当前批准时，不派生需求设计节点。

### AC-003 需求设计与功能点产物

验收条件：

- analysis 当前批准后才允许领取 design 工作；
- 需求设计可产出版本化 Feature，Feature 关联需求并绑定验收标准；
- Feature 只在需求设计详情中展示，不生成主画布节点；
- design 当前批准后才派生任务拆分节点。

### AC-004 设计和契约

验收条件：

- 可创建设计文档；
- 设计可关联功能点；
- 可创建 API/Data Contract；
- Contract 可冻结；
- 冻结 Contract 不可直接修改；
- DesignDoc/Contract 自身批准不替代 Requirement design 阶段批准。

### AC-005 任务契约

验收条件：

- 可创建任务；
- 任务必须包含 goal、boundary、impactAreas、completionCriteria；
- 缺少关键字段或可写 path 影响范围不能提交 Requirement split 评审；
- 任务可关联需求、功能点、设计和契约；
- 唯一任务拆分节点固化 Task 到 Feature 覆盖、依赖和逐 Task 验收标准；
- TaskContract 不创建独立 ReviewRound；
- split 当前批准后在同一事务把关联 draft Task 释放到 ready，并派生 N 个代码编写节点。

### AC-006 任务领取

验收条件：

- ready 任务可领取；
- 所属 Requirement split 必须保持当前有效批准；
- 领取后生成 TaskLease；
- 领取后生成 ContextSnapshot；
- 已领取任务不能被其他 Agent 同时领取。

### AC-007 Context Package

验收条件：

- Agent 可获取任务完整上下文；
- 包含需求、功能点、设计、契约、任务、依赖、影响范围、测试、评审、Issue；
- 返回 contextSnapshotId；
- 版本信息完整。

### AC-008 ChangeSet

验收条件：

- Agent 可提交 ChangeSet；
- ChangeSet 绑定 task；
- ChangeSet 绑定 contextSnapshot；
- ChangeSet 包含 commit；
- 提交响应不包含 `reviewRound`，也不创建 target=changeset 的 ReviewRound/review 工作项；
- 提交后任务状态变化；
- 时间线记录提交人和 commit。

### AC-009 测试

验收条件：

- 可创建测试用例；
- 测试用例可绑定验收标准；
- 可提交测试执行；
- failed TestRun 自动生成 Issue；
- failed TestRun 使任务变红；
- passed TestRun 可用于任务完成判断。

### AC-010 评审

验收条件：

- Review 绑定真实 Requirement/Task stage 或 Design/Contract 的不可变 Revision；
- Task development ReviewRound 固化当前 ChangeSet/Git/CI 并承担唯一代码审核，ChangeSet 不单独评审；
- approved 可用于完成判断；
- changes_requested 自动生成 Issue；
- 评审记录进入时间线。

### AC-011 任务完成

验收条件：

Task acceptance 只有在以下条件满足时才能由独立 reviewer 批准并原子完成 Task：

- 有有效 ChangeSet；
- 必要测试全部 passed；
- Task development ReviewRound 当前有效 approved；
- 无 open high/critical Issue；
- 上下文未过期或已处理；
- 依赖任务完成。

否则批准被拒绝并返回完成门禁缺口；不得先批准再依赖额外 `complete_task` 补救。

### AC-012 需求完成

验收条件：

- 所有关联任务 done 后需求自动 done；
- 任一任务 failed/blocked 时需求变 problem；
- 画布颜色同步变化。

### AC-013 画布

验收条件：

- split 当前批准后派生 N 个 Task 的完整单需求主画布严格展示 `3 + 3N` 个节点和 `2 + 3N` 条
  `workflow_next`；Feature、ChangeSet、TestCase 或 Review 不作为独立主节点；
- 六阶段只有 `effectiveStatus=approved && isCurrent=true` 时审核通过；available、pending_review、approved、
  changes_requested 四态、active execution 正交、stale/blocked 及下游不得回染上游均有正反向断言；
- 下一节点只在前序当前批准后首次派生；已派生节点遇上游 stale 时保留原 ID/坐标与四态审核生命周期，并
  叠加 blocked/context_stale qualifier；
- 验收节点必须来自服务端逐 Task 重算完整 Completion Gate，并同时检查 Feature/Task
  high/critical Issue、`stage:acceptance` Issue 和 Task 相关 open Conflict；不得以 Task done、历史回执或
  已加载分页子集替代。任一 Git/Review/Test/CI/机器验收/Context/依赖/Issue/Conflict/Baseline 条件失败均
  fail closed；
- Requirement Drawer 展示分析、设计和拆分 Revision；设计页列出 Feature 产物，拆分页列出 Task/Feature
  覆盖；Task 三阶段 Drawer 打开同一真实 Task；分页显示准确 X/Y 且不影响服务端 Gate；
- 侧栏详情和浏览器 reload 后的 Requirement 深链均能恢复三个 Requirement 阶段；
- stage Issue、TestRun Issue、代码 Review/CI Issue 和验收 Issue 只出现在其原阶段；普通 Requirement
  Review Issue 只进入需求阶段，DesignDoc/Contract Review Issue 只进入需求设计节点，且不得广播到兄弟 Task；
- Task 分支选中态和非全部筛选态均保持文字对比度，axe serious/critical 为 0；
- 鼠标单击、Enter 和 Space 激活同一 Task 时，选中节点、六阶段轨道、Drawer 和“Requirement 公共链 +
  Task 三节点”分支高亮完全一致；
- 红色节点可查看失败 Issue；
- 节点可展开/收起；
- 节点可查看时间线；
- 新 Task 分支首次派生后未锁定节点自动重排且公共链居中；项目总览多个 Requirement 即使理想中点相同也
  保持至少一个泳道节距且重复物化坐标稳定；节点 PATCH/保存布局后锁定，常规投影刷新保留；
- 投影语义版本为 `CANVAS_PROJECTION_VERSION=5`，旧物化版本首次读取后重建为 v5。

### AC-014 时间线

验收条件：

- 所有关键动作进入 Timeline；
- 可按 target 查询；
- 可看到 actor Account/API Key/Agent；
- 可看到状态变化。

### AC-015 幂等

验收条件：

- 同 Idempotency-Key 重复创建对象不重复；
- 返回相同对象或相同响应；
- 不产生重复业务数据。

## 2. 必测项（执行优先级 P1）

本节所有验收项均为交付必测项，P1 仅表示执行顺序排在 P0 之后，不表示可选或可后置。

### AC-101 冲突检测（必测，执行优先级 P1）

- 同一 API/Table 被多个 active task 修改时产生冲突；
- 冲突显示在任务和画布上。

### AC-102 上下文过期（必测，执行优先级 P1）

- Contract 变更后，旧 ContextSnapshot 标记 stale；
- Agent 提交旧 snapshot 时得到提示。

### AC-103 Change Request（必测，执行优先级 P1）

- 冻结对象修改必须创建 Change Request；
- 接受变更后能标记受影响任务。

### AC-104 实时刷新（必测，执行优先级 P1）

- 任务状态变化后画布可实时更新。

### AC-105 Q 版小人四态动画（必测，执行优先级 P1）

验收条件：

- Agent 开始阶段工作后，所属 Requirement/Task 节点的 Q 版工位显示 busy，审核四态保持不变；
- 测试或评审失败后，原节点工位显示 error 动画，不新增失败节点；
- 阶段首次满足 current approved 时播放 celebrate，刷新不重播；`available`、`pending_review` 以及带 stale
  qualifier 的节点不得 celebrate；
- 节点处于视口外时，小人动画暂停。

### AC-106 人类多人实时协作（必测，执行优先级 P1）

验收条件：

- 两个浏览器会话（用户 A、用户 B）同时打开同一画布时，双方均可在在线用户列表中看到对方；
- A 开始编辑某设计文档时，B 端对应节点显示软锁头像/名称徽标；
- A 保存文档后，B 收到更新；
- A 拖拽某节点后，B 端在 2 秒内同步该节点位置（last-write-wins）；
- 拖拽 PATCH 后节点位置锁定，后续投影刷新不覆盖；未拖拽节点仍可随新 Task 分支首次派生自动重排；
- 浏览器端 SSE 订阅使用一次性短时 stream token 鉴权，API Key 与会话凭证不出现在 SSE URL 中。

### AC-107 测试环境子系统（必测，执行优先级 P1）

验收条件（详见 02_architecture/10_TEST_DATA_ENVIRONMENT_DESIGN.md）：

- Agent 可领取（claim）测试环境，领取响应不含明文凭证；
- Agent 可通过一次性凭证接口获取环境凭证，凭证只能获取一次；
- Agent 可对已领取环境应用数据快照；
- 租约过期后环境被自动回收，回收完成后状态回到 available。

### AC-108 任务拆分建议（必测，执行优先级 P1）

验收条件（详见 02_architecture/09_TASK_SPLITTING_DESIGN.md）：

- Requirement design 当前批准后才开放并可领取唯一 split 执行工作；
- 对含结构化 impact 或有效 Contract 的 DesignDoc 请求拆分建议，返回开发 Task 草案列表；
- 每个草案均包含 goal、boundary、completionCriteria、testRequirements、ImpactArea、依赖和理由，不生成独立
  测试 Task；创建 Task 时 `featureIds` 支持一个或多个 Feature；
- 无结构化 impact 且无有效 Contract 时返回 `409 WORKFLOW_STAGE_EVIDENCE_INCOMPLETE`，不生成 `src/*` 占位。

## 3. 验收失败规则

以下任一项失败，不得认为交付验收通过：

- 任务可以绕过测试/评审直接 done；
- API Key 明文入库；
- 测试失败不生成 Issue；
- 评审不绑定版本；
- Context Package 缺少核心上下文；
- 画布红色节点看不到失败原因。
