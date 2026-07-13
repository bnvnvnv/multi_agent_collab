# 无限画布交互规范

版本：v0.7
日期：2026-07-13

## 1. 画布定位

无限画布是研发协作图谱的可视化入口。系统同时维护两种展示语义：

- **主流程画布**：给人类快速判断进度，展示三个 Requirement 阶段和逐 Task 的三个交付阶段；
- **专项审计视图**：按问题、依赖、测试、评审或变更追溯需要展开 canonical graph 的事实对象。

CanvasNode/CanvasEdge 只保存投影和视图状态。拖拽、折叠或删除视图连线不能改变底层业务关系。

## 2. 主流程投影

### 2.1 固定节点集合

单需求主画布的可见节点类型固定为：

| 顺序 | `entityType` | 界面文案 | 数量 |
|---|---|---|---|
| 01 | `requirement_analysis_phase` | 需求分析 | 每个需求 1 个 |
| 02 | `requirement_design_phase` | 需求设计 | 分析批准后每个需求 1 个 |
| 03 | `task_split_phase` | 任务拆分 | 设计批准后每个需求 1 个 |
| 04 | `task` 或 `development_phase` | 代码编写 | 拆分批准后每个真实 Task 1 个 |
| 05 | `verification_phase` | 测试 | 对应 Task development 批准后 1 个 |
| 06 | `acceptance_phase` | 验收 | 对应 Task 测试批准后 1 个 |

默认连线统一为 `workflow_next`：

```text
需求分析 -> 需求设计 -> 任务拆分 -> 开发任务 A -> 测试 A -> 验收 A
                             ├-> 开发任务 B -> 测试 B -> 验收 B
                             └-> ...
```

Feature 是需求设计 Revision 的版本化结构化产物，在需求设计详情中展示，不生成主画布节点。任务拆分
Revision 固化 Task、Feature 覆盖、依赖、影响范围和验收标准；只有拆分当前批准后才首次显示真实 Task。
ChangeSet、Commit、TestCase、TestRun、Review、Issue、ChangeRequest 和 Decision 是节点内事实或证据。

对任务拆分当前批准后派生 N 个开发任务的完整需求，可见节点数严格为 `3 + 3N`，`workflow_next` 边数为
`2 + 3N`。

### 2.2 每任务横向泳道

主画布禁止使用让阶段顺序难以辨认的 radial-tree。默认布局为从左到右的分层泳道：

```text
需求分析 -> 需求设计 -> 任务拆分 ─┬-> TASK-1 -> 测试 -> 验收
                                  ├-> TASK-2 -> 测试 -> 验收
                                  └-> TASK-3 -> 测试 -> 验收
```

- 三个 Requirement 节点固定在左侧公共链，并按全部 Task 分支垂直居中；
- 每个真实 Task 及其测试、验收节点共享同一行基线；
- 所有泳道使用相同列宽，阶段不会因标题或动态计数横向跳动；
- 泳道间距足以容纳选中描边、边标签和工位动画；
- 跨 Task 依赖/冲突只使用次级边，默认弱化，聚焦时才高亮；
- 首次进入自动 framing 一次，实时更新和加载更多不得重置用户视口。

### 2.3 阶段投影数据

阶段节点是合成投影，至少包含：

```json
{
  "entityType": "verification_phase",
  "entityId": "task_001",
  "label": "TASK-7 优惠券叠加校验",
  "status": "pending_review",
  "aggregatedStatus": "yellow",
  "phase": "verification",
  "phaseLabel": "测试",
  "detailTarget": {
    "entityType": "task",
    "entityId": "task_001",
    "taskId": "task_001"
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

- 三个 Requirement 阶段可复用 Requirement ID，三个交付阶段可复用所属 Task ID；唯一键必须同时包含
  `entityType`；
- 规划三节点的 `detailTarget` 必须是所属 Requirement；开发、测试和验收节点必须是所属真实 Task；
- `status` 和 `aggregatedStatus` 由服务端计算，颜色映射由前端完成；
- `metrics` 最多在节点中显示三项，完整集合进入详情；
- `workers` 节点内最多显示三个工位，超出部分以 `+N` 进入详情；
- `review` 表达多轮对抗评审摘要，Review 事实仍在 canonical graph；
- `issues` 只携带可展示摘要，详情按需加载。

每个节点的 `review` 只表达该节点当前不可变 Revision 的评审摘要。需求设计详情列出 Feature 产物，任务拆分
详情列出 Task 覆盖；不同阶段或不同 Task 的轮次不能合成一个 `latestRound`。

### 2.4 阶段完成真值

对六个可见阶段：

| Review / Evidence 真值 | 产品审核状态 | Qualifier 与完成表达 |
|---|---|---|
| 可执行且无 active assignment | `available` | 待领取 + idle 工位 |
| 执行产出完成且最新 Review Round 为 open | `pending_review` | 待审核；Reviewer 领取后工位 busy |
| `effectiveStatus=approved && isCurrent=true` | `approved` | 审核通过；首次跃迁可 celebrate |
| `changes_requested` / `rejected` | `changes_requested` | 审核不通过及 Issue 入口；可重新领取整改 |
| `effectiveStatus=stale` | `available` | 叠加橙色 `context_stale`，显示 `invalidReason` |
| 前序已派生后失效 | 保持上述四态之一 | 叠加 `blocked/context_stale`，保留身份与坐标并禁止推进 |

状态和 `aggregatedStatus` 只从当前节点的阶段证据与 Review 真值派生。Task/evidence 的 canonical `ready`
不属于上述产品审核四态。下游 Task、TestRun 或后续阶段即使已经通过，也不得把上游节点回染为 green；
历史 `latestStatus=approved` 不能替代 current approval。active Assignment/Lease 与四态审核正交，领取只改变
`workers`/租约，不直接改变审核结论。

## 3. 专项审计视图

### 3.1 项目总览

展示需求、总体健康、Task 验收比例和关键阻塞，不展开每条证据。

### 3.2 任务依赖与冲突

展示 TaskContract、ImpactArea、依赖、冲突和上下文过期关系。该视图中的“任务”特指带 `TASK-n`
短编号的 TaskContract；页面入口仍归入“Agent 工作池”或“审计视图”。

### 3.3 测试覆盖

展示验收标准、TestCase、TestRun、ChangeSet 和覆盖边。这里允许一条测试用例一个审计节点，因为目的
是检查证据覆盖；返回主流程后仍折叠为每 Task 一个测试阶段节点。

### 3.4 评审与问题

展示 Review 轮次、目标对象版本、Issue、修复和验证证据。打回关系是事实边或时间线记录，不创建
“打回”业务实体或主流程节点。

### 3.5 变更追溯与 Agent 工作

- 变更追溯：Contract Baseline -> TaskContract -> ChangeSet -> Commit/PR -> TestRun/Review；
- Agent 工作：按工种展示可领取、持有、租约、阻塞和完成的 Agent 工作项。

切换专项视图必须保留当前 Requirement、Task、Feature 筛选上下文，并提供返回主流程的固定入口。

## 4. 节点操作

| 操作 | 主流程行为 |
|---|---|
| 单击 | 选中，打开 `detailTarget` 的聚合详情 |
| 双击 | 可编辑文档进入抽屉编辑态；其他节点只打开详情 |
| Enter / Space | 调用与单击同一激活函数，产生相同选中、阶段轨道、`detailTarget`、Drawer 和分支高亮 |
| 右键 | 打开与当前阶段及权限相符的上下文菜单 |
| 拖动 | 保存视图位置并锁定该节点坐标，不改变业务关系 |
| 折叠 | 切换紧凑/展开工位和摘要，不改变门禁派生关系 |
| 聚焦 | 沿 `workflow_next` 高亮三节点 Requirement 公共链与当前 Task 的开发/测试/验收，不扩散到兄弟 Task |
| 查看问题 | 在原节点详情中打开问题页签 |
| 查看评审 | 在原节点详情中打开评审轮次页签 |

投影节点的命令必须经 `detailTarget` 和服务端 next-actions 决定。前端不得根据颜色猜测可执行命令。

### 4.1 聚合详情

- Requirement Drawer 按阶段展示分析 Revision、DesignDoc/Contract/Feature 产物以及 Task 拆分 Revision；
- Task、测试和验收 Drawer 打开同一真实 Task，完整加载 Feature 覆盖、ChangeSet、测试、评审、Issue 和时间线；
- Agent 工作项按服务端分页读取，标题显示“已加载 X / 共 Y”；加载更多时保留并按 ID 去重已有记录，
  明确展示 loading/error/retry/hasMore。未取完页时不能声称已展示全量，也不能据当前页计算阶段状态；
- 不允许使用 Feature、数组第一项或任意“代表 Task”填充阶段详情；服务端 `detailTarget` 是唯一目标真值。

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
4. 保持原节点身份、坐标和 Task 泳道不变；
5. 修复并复评后继续更新同一节点。

Issue 必须按服务端真实范围与 stage 精确展示。Analysis/Design/Split Issue 留在对应 Requirement 阶段；
Development/Verification/Acceptance Issue 留在对应 Task 阶段。DesignDoc/Contract Review Issue 进入需求设计
节点，TestRun、代码 Review/CI 和验收 Issue 进入同一 Task 的测试、开发和验收节点，不得广播到兄弟 Task。
禁止创建 Review、Issue、失败、打回或返工主节点。

## 6. 连线与布局操作

- 主流程实线只表达 `workflow_next`；
- 依赖使用虚线，冲突使用橙色强调边，跨需求引用使用紫色标记；
- 红色表示已发生失败/阻塞关系，不能只靠颜色，必须有图标或文本；
- 主流程关系线不可手动创建或删除；
- 用户创建的注释/视图连线必须明确标记为视图数据；
- `canvas_nodes.position_locked=false` 的节点属于自动布局；新 Task 分支首次派生或投影刷新时允许重排这些节点，
  每条 Task 分支保持同一行，未锁定 Requirement 公共链按全部分支垂直居中；
- 项目总览有多个 Requirement 时，未锁定根节点按理想分支中点和稳定键排序，并强制至少一个泳道节距；
  两个需求理想中点相同、交叉拥有分支或重复重物化时都不得重叠/抖动；
- 节点拖拽 PATCH 或“保存布局”提交坐标后，服务端将对应节点 `position_locked=true`；后续常规投影刷新
  保留锁定坐标；
- 新 Task 首次派生新泳道时可调整未锁定节点，但不得重置当前缩放/平移，也不得把锁定节点移走。

## 7. 缩放与内容分层

### 7.1 远景

显示阶段编号、状态色条、短标题、阻塞/问题计数和工位轮廓。人物、电脑和桌椅仍须可辨认，不退化为头像。

### 7.2 标准视图

显示阶段、标题、文字状态、评审摘要、关键计数及最多三个完整迷你工位。

### 7.3 近景

显示 Agent 名称/工种、最新评审结论和更多计数；完整 Markdown、测试步骤和评审正文只在详情抽屉渲染。

内容分层使用离散阈值，字体大小不得随视口连续缩放。每个缩放档位使用稳定节点尺寸，避免布局抖动。

原生 Fit View 控件的语义为“适应可读视图”，不是强制把完整拓扑塞进当前视口。它必须设置响应式最小
zoom：390px 保证可见节点宽度至少 200px，1280px 保证至少 175px；超出部分通过画布平移和六阶段导航
定位。禁止绕过该下限把人物、REQ/TASK 编号、状态或评审摘要压成缩略色块。

## 8. 实时更新与多人协作

### 8.1 SSE 通道

浏览器先以 `POST /events/stream-token` 获取一次性短时 token，再建立 SSE；断线携带 `Last-Event-ID`
补偿。只有补偿失败时才刷新当前视图，禁止每个事件全量重载画布。

事件类型以 `02_architecture/05_EVENT_AND_TIMELINE_MODEL.md` 为唯一真源。典型响应：

| 事件 | 画布响应 |
|---|---|
| `task.claimed` / `agent.online` | 更新所属阶段工位与在线状态 |
| `changeset.submitted` | 更新 Task 代码编写节点计数和阶段状态 |
| `test_run.failed` | 原 Task 测试节点转为失败态，显示原因入口 |
| `review.approved` | 更新原节点轮次；满足门禁时首次派生下一阶段 |
| `review.changes_requested` | 原节点显示打回，不生成节点 |
| `issue.created` | 原所属节点增加问题计数并上卷状态 |
| `task.context_stale` / `conflict.detected` | 原节点显示橙色阻塞语义和恢复动作 |
| `task.lease_expired` | 工位解除持有，工作项回到 Agent 工作池 |
| `canvas.node.moved` | 按服务端事件时序校正坐标 |
| Feature 产物更新 | 更新需求设计节点计数，不增加主画布节点 |
| Task 首次派生 / 投影 resync | 接收未锁定节点的新自动坐标，保持当前 viewport；锁定节点坐标不变 |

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
- Requirement 从侧栏详情或刷新后的分享深链打开时，Drawer 必须从同一单需求 Canvas 投影恢复分析、设计和
  拆分阶段；不得依赖此前点击画布节点留下的内存 props；
- Task 分支聚焦和状态筛选不得对整个节点施加低透明度，文字对比度必须保持合规；两种状态都进入 axe 门禁；
- 移动端按横向研发流水线浏览，不把事实节点压成不可读窄卡；固定六阶段导航使用紧凑图标/短标签且无需横向滚动；
- 390px 下侧栏改为横向对象条，Drawer 全屏，MiniMap 隐藏，工具栏横向滚动；
- 文本截断必须保留完整 title/可访问名称，不能逐字换行或溢出节点；
- Playwright 需验证桌面与移动端画布非空、节点不重叠、工位可辨认、打回节点数不增加。
