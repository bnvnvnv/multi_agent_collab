# 无限画布交互规范

版本：v0.6
日期：2026-07-12

## 1. 画布定位

无限画布是研发协作图谱的可视化入口。系统同时维护两种展示语义：

- **主流程画布**：给人类快速判断进度，只展示“需求与方案设计”根节点、功能点和三个交付阶段；
- **专项审计视图**：按问题、依赖、测试、评审或变更追溯需要展开 canonical graph 的事实对象。

CanvasNode/CanvasEdge 只保存投影和视图状态。拖拽、折叠或删除视图连线不能改变底层业务关系。

## 2. 主流程投影

### 2.1 固定节点集合

单需求主画布的可见节点类型固定为：

| 顺序 | `entityType` | 界面文案 | 数量 |
|---|---|---|---|
| 01 | `requirement` | 需求与方案设计 | 每个需求 1 个 |
| 02 | `feature` | 功能点 | 每个功能点 1 个 |
| 03 | `development_phase` | 编码实现 | 每个功能点 1 个 |
| 04 | `verification_phase` | 测试用例 | 每个功能点 1 个 |
| 05 | `acceptance_phase` | 完整验收 | 每个功能点 1 个 |

默认连线统一为 `workflow_next`：

```text
需求与方案设计 -> 功能点 -> 编码实现 -> 测试用例 -> 完整验收
```

DesignDoc、Contract 和 Feature `design` Stage 仍是进入编码前的版本化事实与强制 Gate，但折叠到唯一
Requirement 根节点，不生成 `design_phase` 可见节点。TaskContract、ImpactArea、ChangeSet、Commit、
TestCase、TestRun、Review、Issue、ChangeRequest 和 Decision 同样是节点内事实或证据。增加设计文档、
用例、评审轮次、打回记录或 Issue 时，只更新所属节点的聚合状态、计数和详情，主画布节点数量不得增长。

对含 N 个 Feature 的需求，可见节点数严格为 `1 + 4N`，`workflow_next` 边数严格为 `4N`。

### 2.2 每功能点横向泳道

主画布禁止使用让阶段顺序难以辨认的 radial-tree。默认布局为从左到右的分层泳道：

```text
                              ┌ 功能点 A -> 编码实现 -> 测试用例 -> 完整验收
需求与方案设计 ───────────────┼ 功能点 B -> 编码实现 -> 测试用例 -> 完整验收
                              └ 功能点 C -> 编码实现 -> 测试用例 -> 完整验收
```

- 需求节点固定在最左侧并垂直居中；
- 每个功能点及其三个交付阶段共享同一行基线；
- 所有泳道使用相同列宽，阶段不会因标题或动态计数横向跳动；
- 泳道间距足以容纳选中描边、边标签和工位动画；
- 跨功能点依赖/冲突只使用次级边，默认弱化，聚焦时才高亮；
- 首次进入自动 framing 一次，实时更新和加载更多不得重置用户视口。

### 2.3 阶段投影数据

阶段节点是合成投影，至少包含：

```json
{
  "entityType": "verification_phase",
  "entityId": "feature_001",
  "label": "优惠券叠加校验",
  "status": "reviewing",
  "aggregatedStatus": "yellow",
  "phase": "verification",
  "phaseLabel": "测试用例",
  "detailTarget": {
    "entityType": "feature",
    "entityId": "feature_001"
  },
  "review": {
    "rounds": 3,
    "latestRound": 3,
    "latestStatus": "open",
    "effectiveStatus": "open",
    "isCurrent": false
  },
  "metrics": [
    { "key": "testCases", "label": "用例", "value": 18 },
    { "key": "passed", "label": "通过", "value": 15, "total": 18 }
  ],
  "workers": [
    { "agentId": "agent_test_01", "name": "测试 Agent", "role": "test", "state": "busy" }
  ],
  "issues": [
    { "id": "issue_01", "seq": 7, "severity": "high", "status": "open" }
  ]
}
```

约束：

- `entityId` 在阶段节点中可复用所属 Feature ID，唯一键必须同时包含 `entityType`；
- 功能点、编码、测试和验收节点的 `detailTarget` 必须是所属真实 Feature；禁止把合成阶段或任意首个
  Task 当成阶段详情目标；
- `status` 和 `aggregatedStatus` 由服务端计算，颜色映射由前端完成；
- `metrics` 最多在节点中显示三项，完整集合进入详情；
- `workers` 节点内最多显示三个工位，超出部分以 `+N` 进入详情；
- `review` 表达多轮对抗评审摘要，Review 事实仍在 canonical graph；
- `issues` 只携带可展示摘要，详情按需加载。

Requirement 根节点的 `review` 只表达 Requirement Review；各 Feature 的 design Review/Gate 必须以
结构化明细或指标进入根节点详情，不能把不同目标的轮次合成一个 `latestRound`。每个编码节点还必须
展示自己对应 Feature 的 design Gate 是否满足及阻塞原因。

### 2.4 阶段完成真值

对 `feature`、`development`、`verification`、`acceptance` 四个可见 Feature Stage：

| Review / Evidence 真值 | 节点状态 | 完成表达 |
|---|---|---|
| `effectiveStatus=approved && isCurrent=true` | `done` | green + 已完成；首次跃迁可 celebrate |
| Evidence Gate 齐全，但没有当前有效批准 | `ready` | 黄色待评审，不得显示完成 |
| 最新 Review Round 为 open | `reviewing` | 黄色评审中 |
| `effectiveStatus=stale` | `context_stale` | 橙色批准失效，显示 `invalidReason` |
| `changes_requested` / `rejected` | 同名失败状态 | 红色打回/拒绝及 Issue 入口 |
| Evidence Gate 未齐全 | 本阶段证据状态 | 草稿、进行中或失败 |

状态和 `aggregatedStatus` 只从当前节点的阶段证据与 Review 真值派生。下游 Task、TestRun 或后续阶段即使
已经通过，也不得把上游节点回染为 green；历史 `latestStatus=approved` 不能替代 current approval。

## 3. 专项审计视图

### 3.1 项目总览

展示需求、总体健康、功能点完成比例和关键阻塞，不展开每条证据。

### 3.2 任务依赖与冲突

展示 TaskContract、ImpactArea、依赖、冲突和上下文过期关系。该视图中的“任务”特指带 `TASK-n`
短编号的 TaskContract；页面入口仍归入“Agent 工作池”或“审计视图”。

### 3.3 测试覆盖

展示验收标准、TestCase、TestRun、ChangeSet 和覆盖边。这里允许一条测试用例一个审计节点，因为目的
是检查证据覆盖；返回主流程后仍折叠为每功能点一个“测试用例”阶段节点。

### 3.4 评审与问题

展示 Review 轮次、目标对象版本、Issue、修复和验证证据。打回关系是事实边或时间线记录，不创建
“打回”业务实体或主流程节点。

### 3.5 变更追溯与 Agent 工作

- 变更追溯：Contract Baseline -> TaskContract -> ChangeSet -> Commit/PR -> TestRun/Review；
- Agent 工作：按工种展示可领取、持有、租约、阻塞和完成的 Agent 工作项。

切换专项视图必须保留当前需求、功能点和筛选上下文，并提供返回主流程的固定入口。

## 4. 节点操作

| 操作 | 主流程行为 |
|---|---|
| 单击 | 选中，打开 `detailTarget` 的聚合详情 |
| 双击 | 可编辑文档进入抽屉编辑态；其他节点只打开详情 |
| Enter / Space | 调用与单击同一激活函数，产生相同选中、阶段轨道、`detailTarget`、Drawer 和分支高亮 |
| 右键 | 打开与当前阶段及权限相符的上下文菜单 |
| 拖动 | 保存视图位置并锁定该节点坐标，不改变业务关系 |
| 折叠 | 切换紧凑/展开工位和摘要，不隐藏下一阶段 |
| 聚焦 | 居中并高亮当前功能点从功能点到验收的完整四节点路径，并保留需求根节点 |
| 查看问题 | 在原节点详情中打开问题页签 |
| 查看评审 | 在原节点详情中打开评审轮次页签 |

投影节点的命令必须经 `detailTarget` 和服务端 next-actions 决定。前端不得根据颜色猜测可执行命令。

### 4.1 聚合详情

- Requirement Drawer 按 Feature 列出全部 design Gate；每项显示 FEAT 编号、标题、设计/契约计数、
  `effectiveStatus`、`isCurrent`、轮次和失效原因，并以真实 Feature design Stage 打开评审；
- Feature、编码、测试和验收 Drawer 都先展示 Feature 聚合视图，完整加载该 Feature 的全部 Agent 工作项、
  ChangeSet、测试、评审、Issue 和时间线入口；
- Agent 工作项按服务端分页读取，标题显示“已加载 X / 共 Y”；加载更多时保留并按 ID 去重已有记录，
  明确展示 loading/error/retry/hasMore。未取完页时不能声称已展示全量，也不能据当前页计算阶段状态；
- 不允许使用数组第一项、最早 Task 或任意“代表 Task”填充阶段详情。用户明确点击某条 Agent 工作项后，
  才打开该 Task 的完整证据链。

## 5. 评审、失败与打回交互

### 5.1 多轮对抗评审

- 节点显示“对抗评审 N 轮”、最新轮次和结论；
- 打开评审页签可查看每轮目标版本、评审者、结构化意见、结论及关联 Issue；
- 新一轮不能覆盖旧一轮；
- 目标版本变化后，旧结论显示历史标记，不冒充当前版本通过。

### 5.2 打回不新增节点

收到 `review.changes_requested`、`test_run.failed` 或关联 Issue 后：

1. 更新原阶段节点的聚合状态和 error 工位；
2. 更新轮次、失败计数及原因入口；
3. 在时间线追加事件；
4. 保持原节点坐标和功能点泳道不变；
5. 修复并复评后继续更新同一节点。

Issue 必须按服务端 `Feature + stage` 或可信来源精确展示。显式 Design Stage Issue 留在 Requirement 根节点
对应 Gate；普通 Requirement Review Issue 只进入真实 Requirement 根节点，普通 DesignDoc/Contract Review
Issue 只进入其关联 Feature 的 design Gate，不得通过 Task 聚合广播到同需求其他 Feature。TestRun、代码
Review/CI 和 Acceptance Issue 分别留在测试、编码和验收阶段，不得在整条 Feature 泳道复制。
禁止创建 Review、Issue、失败、打回或返工主节点。

## 6. 连线与布局操作

- 主流程实线只表达 `workflow_next`；
- 依赖使用虚线，冲突使用橙色强调边，跨需求引用使用紫色标记；
- 红色表示已发生失败/阻塞关系，不能只靠颜色，必须有图标或文本；
- 主流程关系线不可手动创建或删除；
- 用户创建的注释/视图连线必须明确标记为视图数据；
- `canvas_nodes.position_locked=false` 的节点属于自动布局；新增 Feature 或投影刷新时允许重排这些节点，
  每条分支保持同一行，未锁定 Requirement 根节点按全部分支垂直居中；
- 项目总览有多个 Requirement 时，未锁定根节点按理想分支中点和稳定键排序，并强制至少一个泳道节距；
  两个需求理想中点相同、交叉拥有分支或重复重物化时都不得重叠/抖动；
- 节点拖拽 PATCH 或“保存布局”提交坐标后，服务端将对应节点 `position_locked=true`；后续常规投影刷新
  保留锁定坐标；
- 新功能点插入新泳道时可调整未锁定节点，但不得重置当前缩放/平移，也不得把锁定节点移走。

## 7. 缩放与内容分层

### 7.1 远景

显示阶段编号、状态色条、短标题、阻塞/问题计数和工位轮廓。人物、电脑和桌椅仍须可辨认，不退化为头像。

### 7.2 标准视图

显示阶段、标题、文字状态、评审摘要、关键计数及最多三个完整迷你工位。

### 7.3 近景

显示 Agent 名称/工种、最新评审结论和更多计数；完整 Markdown、测试步骤和评审正文只在详情抽屉渲染。

内容分层使用离散阈值，字体大小不得随视口连续缩放。每个缩放档位使用稳定节点尺寸，避免布局抖动。

## 8. 实时更新与多人协作

### 8.1 SSE 通道

浏览器先以 `POST /events/stream-token` 获取一次性短时 token，再建立 SSE；断线携带 `Last-Event-ID`
补偿。只有补偿失败时才刷新当前视图，禁止每个事件全量重载画布。

事件类型以 `02_architecture/05_EVENT_AND_TIMELINE_MODEL.md` 为唯一真源。典型响应：

| 事件 | 画布响应 |
|---|---|
| `task.claimed` / `agent.online` | 更新所属阶段工位与在线状态 |
| `changeset.submitted` | 更新编码实现计数和阶段状态 |
| `test_run.failed` | 原测试用例节点转为失败态，显示原因入口 |
| `review.approved` | 更新原节点轮次；满足门禁时推进阶段 |
| `review.changes_requested` | 原节点显示打回，不生成节点 |
| `issue.created` | 原所属节点增加问题计数并上卷状态 |
| `task.context_stale` / `conflict.detected` | 原节点显示橙色阻塞语义和恢复动作 |
| `task.lease_expired` | 工位解除持有，工作项回到 Agent 工作池 |
| `canvas.node.moved` | 按服务端事件时序校正坐标 |
| Feature 新增 / 投影 resync | 接收未锁定节点的新自动坐标，保持当前 viewport；锁定节点坐标不变 |

### 8.2 多人编辑

- 同一节点拖拽采用本地乐观更新，最终按服务端 `canvas.node.moved` 时序校正并进入位置锁定；
- 顶栏显示在线主体，主流程工位只显示该阶段实际执行主体；
- 文档软锁显示编辑者的小型身份标记，不得把软锁头像误当作工位 Agent；
- 软锁只提示并行编辑风险，不替代乐观锁和版本冲突处理。

## 9. 办公室画布交互

- 画布背景可用低对比度正交网格、泳道分带和走道线形成办公室平面感；
- 背景不得使用照片、渐变球、强纹理或装饰家具遮挡连线；
- 工位 hover 只显示 Agent 名称、工种、当前工作项和状态 tooltip，不移动节点内容；
- 单击具体工位时，在同一阶段详情的 Agent 工作项页签中定位该主体；
- busy、error 等循环动画只为视口内工位运行；同屏 error 动画需要限流；
- 完成事实保持 `celebrate` 静态状态与“已完成”文字；跳跃/撒花仅在首次完成跃迁时播放一次，刷新不重播；
- 关闭动画或 reduced motion 模式下，以屏幕内容、姿势和状态文字区分四态。

## 10. 性能与响应式

- 主流程默认窗口 300 节点，最大 2,000；专项审计视图按需分页/懒加载；
- 500 节点目标下平移/缩放保持 60fps；
- 使用视口裁剪、节点虚拟化、摘要渲染和离屏动画暂停；
- 搜索深链必须把目标及一跳上下文并入当前稳定窗口；
- Requirement 从侧栏详情或刷新后的分享深链打开时，Drawer 必须从同一单需求 Canvas 投影恢复逐 Feature
  design Gate；不得依赖此前点击画布节点留下的内存 props；
- 功能点分支聚焦和状态筛选不得对整个节点施加低透明度，文字对比度必须保持合规；两种状态都进入 axe 门禁；
- 移动端按横向研发流水线浏览，不把事实节点压成不可读窄卡；固定五阶段导航使用紧凑图标/短标签且无需横向滚动；
- 390px 下侧栏改为横向对象条，Drawer 全屏，MiniMap 隐藏，工具栏横向滚动；
- 文本截断必须保留完整 title/可访问名称，不能逐字换行或溢出节点；
- Playwright 需验证桌面与移动端画布非空、节点不重叠、工位可辨认、打回节点数不增加。
