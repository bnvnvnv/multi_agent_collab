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
- 创建后画布有需求节点。

### AC-003 功能点拆分

验收条件：

- 可创建功能点；
- 功能点可关联需求；
- 功能点可绑定验收标准；
- 单需求图谱能显示功能点。

### AC-004 设计和契约

验收条件：

- 可创建设计文档；
- 设计可关联功能点；
- 可创建 API/Data Contract；
- Contract 可冻结；
- 冻结 Contract 不可直接修改。

### AC-005 任务契约

验收条件：

- 可创建任务；
- 任务必须包含 goal、boundary、impactAreas、completionCriteria；
- 缺少关键字段不能提交评审；
- 任务可关联需求、功能点、设计和契约。

### AC-006 任务领取

验收条件：

- ready 任务可领取；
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

- Review 绑定 targetType、targetId、targetVersion；
- approved 可用于完成判断；
- changes_requested 自动生成 Issue；
- 评审记录进入时间线。

### AC-011 任务完成

验收条件：

任务只有在以下条件满足时才能 complete：

- 有有效 ChangeSet；
- 必要测试全部 passed；
- 代码评审 approved；
- 无 open high/critical Issue；
- 上下文未过期或已处理；
- 依赖任务完成。

否则返回 COMPLETION_CHECK_FAILED。

### AC-012 需求完成

验收条件：

- 所有关联任务 done 后需求自动 done；
- 任一任务 failed/blocked 时需求变 problem；
- 画布颜色同步变化。

### AC-013 画布

验收条件：

- N 个 Feature 的单需求主画布严格展示 `1 + 4N` 个节点和 `4N` 条 `workflow_next`，不显示
  `design_phase`、Task、ChangeSet、TestCase 或 Review 独立主节点；
- 功能点、编码、测试、验收节点只有 `effectiveStatus=approved && isCurrent=true` 时完成；ready、open、
  stale、changes_requested/rejected 及下游不得回染上游均有正反向断言；
- 验收节点 `ready` 必须来自服务端逐 Task 重算完整 Completion Gate，并同时检查 Feature/Task
  high/critical Issue、`stage:acceptance` Issue 和 Feature 下 open Conflict；不得以 Task done、历史回执或
  已加载分页子集替代。任一 Git/Review/Test/CI/机器验收/Context/依赖/Issue/Conflict/Baseline 条件失败均
  fail closed；
- Requirement Drawer 逐 Feature 展示 Design Gate 并可进入真实 design Review；各阶段 Drawer 以 Feature
  聚合全部 Agent 工作项和证据，不选择首个 Task；工作项超过一页时显示准确“已加载 X / 共 Y”，可重试
  与继续加载，跨页无重复且局部分页不影响服务端阶段 Gate；
- 侧栏详情和浏览器 reload 后的 Requirement 深链均能恢复同一 Design Gate 列表；
- stage Issue、TestRun Issue、代码 Review/CI Issue 和验收 Issue 只出现在其原阶段；普通 Requirement
  Review Issue 只进入真实根节点，普通 DesignDoc/Contract Review Issue 只进入关联 Feature design Gate，
  且不得经 Task 上下文广播到其他 Feature；
- 功能点分支选中态和非全部筛选态均保持文字对比度，axe serious/critical 为 0；
- 鼠标单击、Enter 和 Space 激活同一 Feature 时，选中节点、阶段轨道、Drawer 和“Requirement 根 +
  Feature 四节点”分支高亮完全一致；
- 红色节点可查看失败 Issue；
- 节点可展开/收起；
- 节点可查看时间线；
- 新增 Feature 后未锁定节点自动重排且未锁定根节点居中；项目总览多个 Requirement 即使理想中点相同也
  保持至少一个泳道节距且重复物化坐标稳定；节点 PATCH/保存布局后锁定，常规投影刷新保留；
- 投影语义版本为 `CANVAS_PROJECTION_VERSION=3`，旧物化版本首次读取后重建为 v3。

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

- Agent 开始阶段工作后，画布上所属 Feature 阶段节点的 Q 版工位显示 busy 动画；
- 测试或评审失败后，原 Feature 阶段节点工位显示 error 动画，不新增失败节点；
- 阶段首次满足 current approved 时播放 celebrate，刷新不重播；ready/open/stale 不得 celebrate；
- 节点处于视口外时，小人动画暂停。

### AC-106 人类多人实时协作（必测，执行优先级 P1）

验收条件：

- 两个浏览器会话（用户 A、用户 B）同时打开同一画布时，双方均可在在线用户列表中看到对方；
- A 开始编辑某设计文档时，B 端对应节点显示软锁头像/名称徽标；
- A 保存文档后，B 收到更新；
- A 拖拽某节点后，B 端在 2 秒内同步该节点位置（last-write-wins）；
- 拖拽 PATCH 后节点位置锁定，后续投影刷新不覆盖；未拖拽节点仍可随新增 Feature 自动重排；
- 浏览器端 SSE 订阅使用一次性短时 stream token 鉴权，API Key 与会话凭证不出现在 SSE URL 中。

### AC-107 测试环境子系统（必测，执行优先级 P1）

验收条件（详见 02_architecture/10_TEST_DATA_ENVIRONMENT_DESIGN.md）：

- Agent 可领取（claim）测试环境，领取响应不含明文凭证；
- Agent 可通过一次性凭证接口获取环境凭证，凭证只能获取一次；
- Agent 可对已领取环境应用数据快照；
- 租约过期后环境被自动回收，回收完成后状态回到 available。

### AC-108 任务拆分建议（必测，执行优先级 P1）

验收条件（详见 02_architecture/09_TASK_SPLITTING_DESIGN.md）：

- 可对已批准的设计文档请求拆分建议（POST 拆分建议接口）；
- 返回任务草案列表；
- 每个任务草案均包含 goal、boundary、completionCriteria。

## 3. 验收失败规则

以下任一项失败，不得认为交付验收通过：

- 任务可以绕过测试/评审直接 done；
- API Key 明文入库；
- 测试失败不生成 Issue；
- 评审不绑定版本；
- Context Package 缺少核心上下文；
- 画布红色节点看不到失败原因。
