# 工程化验收标准

版本：v0.3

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

- 单需求画布能展示需求、功能点、设计、任务、ChangeSet、测试、评审；
- 节点颜色正确；
- 红色节点可查看失败 Issue；
- 节点可展开/收起；
- 节点可查看时间线。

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

- 任务进入 in_progress 后，画布上对应任务节点的 Q 版小人显示 busy 动画；
- 任务进入 test_failed 或 review_failed 后，对应节点小人显示 error 动画；
- 任务变为 done 的瞬间，对应节点小人播放 celebrate 动画，随后回到 idle；
- 节点处于视口外时，小人动画暂停。

### AC-106 人类多人实时协作（必测，执行优先级 P1）

验收条件：

- 两个浏览器会话（用户 A、用户 B）同时打开同一画布时，双方均可在在线用户列表中看到对方；
- A 开始编辑某设计文档时，B 端对应节点显示软锁头像/名称徽标；
- A 保存文档后，B 收到更新；
- A 拖拽某节点后，B 端在 2 秒内同步该节点位置（last-write-wins）；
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
