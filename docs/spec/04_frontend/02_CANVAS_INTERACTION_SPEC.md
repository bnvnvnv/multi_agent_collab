# 无限画布交互规范

版本：v0.2

## 1. 画布定位

无限画布是研发协作图谱的可视化入口。它展示需求、功能点、设计、任务、ChangeSet、测试、评审和问题之间的关系。

## 2. 画布视图类型

### 2.1 项目总览画布

展示项目中的所有需求节点和关键状态。

### 2.2 单需求画布

以一个需求为中心，展示该需求的完整链路。

### 2.3 问题画布

只展示失败、阻塞、冲突、过期上下文等问题节点。

### 2.4 依赖画布

展示任务依赖、阻塞和冲突关系。

### 2.5 测试覆盖画布

展示验收标准、测试用例和测试执行的覆盖关系。

## 3. 单需求布局

建议默认使用 radial-tree 或 layered graph。

```text
             Repositories
                  |
Feature A -- Design A -- Task A1 -- ChangeSet -- TestRun -- Review
    |                       |
Requirement Center          Issue
    |
Feature B -- Design B -- Task B1 -- ChangeSet -- TestRun
```

## 4. 节点操作

| 操作 | 说明 |
|---|---|
| 单击 | 选中并打开详情摘要 |
| 双击 | 打开详情抽屉并进入 MarkdownEditor 编辑态（不在画布节点上就地编辑） |
| 右键 | 打开上下文菜单 |
| 拖动 | 移动节点位置 |
| 折叠 | 隐藏子节点内容 |
| 展开 | 显示子节点内容 |
| 聚焦 | 居中并高亮相关路径 |
| 查看路径 | 高亮从需求到该节点的链路 |

## 5. 连线操作

业务关系线不可随意删除。用户可在画布上创建“视图连线”，但真实业务关系必须通过业务动作创建。

连线类型：

- 实线：归属关系；
- 虚线：依赖关系；
- 红线：阻塞/失败；
- 橙线：冲突；
- 紫线：跨需求共享；
- 灰线：历史/已废弃。

## 6. 自动布局规则

### 6.1 首次创建需求

- 需求节点居中；
- 仓库在上方；
- 功能点在左侧或环形第一层；
- 设计在功能点外侧；
- 任务在设计外侧；
- 测试和评审在任务外侧。

### 6.2 新增子节点

- 自动插入到父节点附近；
- 避免与已有节点重叠；
- 保持主链路清晰。

### 6.3 用户手动调整后

- 保存用户坐标；
- 自动布局不覆盖用户手动固定节点，除非用户点击“重新布局”。

## 7. 节点内容分层

### 7.1 缩放很小时

只显示：

- 节点图标；
- 颜色；
- 状态数量。

### 7.2 中等缩放

显示：

- 标题；
- 概述；
- 状态；
- Agent。

### 7.3 放大后

显示：

- Markdown 摘要；
- 关键字段；
- 操作按钮；
- 子状态。

## 8. 实时更新与实时协作

### 8.1 传输通道（统一 SSE）

前端通过 SSE 订阅项目事件（不使用 WebSocket）：

- 浏览器端先调用 `POST /events/stream-token` 换取一次性短时 token，再用该 token 建立 SSE 连接；
- Agent 端直连时走 Authorization 头（见 02_architecture/08 号）；
- 断线重连时携带 `Last-Event-ID` 请求补偿；补偿失败才全量刷新当前视口，禁止无脑全量重载画布。

### 8.2 事件清单

事件类型的唯一真源是 02_architecture/05_EVENT_AND_TIMELINE_MODEL.md，前端不得自造事件名。画布关注的典型事件：

```text
requirement.created
task.claimed
changeset.submitted
test_run.failed
review.approved
review.changes_requested
issue.created
task.completed
conflict.detected
task.context_stale
task.lease_expired
canvas.node.moved
agent.online / agent.offline
```

收到事件后的通用响应：

- 刷新相关节点；
- 更新颜色（由语义状态在前端映射）；
- 更新小人状态；
- 追加时间线；
- 不要全量重载画布，除非结构变更过大。

关键事件的前端响应行为：

| 事件 | 前端响应 |
|---|---|
| conflict.detected | 相关节点变橙色，冲突边高亮 |
| task.context_stale | 节点显示"上下文过期"角标提示 |
| task.lease_expired | 节点解除认领态展示，移除对应 Agent 小人/头像，状态回退展示 |
| canvas.node.moved | 更新对应节点坐标（多人拖拽时以此事件时序为准） |
| agent.online / agent.offline | 更新在线用户/Agent 头像列表与节点上的 Agent 状态 |

### 8.3 多人协作

- 多人拖拽同一节点：last-write-wins，以服务端 `canvas.node.moved` 事件时序为准，本地乐观移动后按服务端事件校正；
- 画布顶部/角落显示在线用户头像列表；
- 他人正在编辑某文档时，对应节点上显示软锁头像（编辑者头像 + 锁标记），提示但不强制阻止进入。

## 9. 性能策略

硬指标：目标 500 节点下平移/缩放保持 60fps。

选型建议：

- 推荐 React Flow（配合视口裁剪/虚拟化）；
- 备选 PixiJS 自绘（节点规模或动画复杂度超出 DOM 承载能力时）。

具体策略：

- 节点虚拟化；
- 子节点懒加载；
- 时间线懒加载；
- 大图默认折叠；
- 搜索结果聚焦；
- 只渲染视窗附近复杂内容；
- 节点内不渲染完整 Markdown，只显示摘要（完整 Markdown 只在详情抽屉渲染）；
- 小人动画用 CSS transform 实现，且视口外暂停。

### 9.1 聚合状态与懒加载

节点聚合状态（子节点状态上卷）由后端计算并随节点数据下发：因为子节点是懒加载的，前端没有全量子节点数据，不能在前端做聚合。上卷优先级：红 > 橙 > 黄 > 灰 > 绿（见 03_NODE_VISUAL_SPEC.md）。

## 10. 画布数据结构

```json
{
  "nodes": [
    {
      "id": "node_task_001",
      "entityType": "task",
      "entityId": "task_001",
      "x": 100,
      "y": 200,
      "width": 320,
      "height": 180,
      "collapsed": true,
      "status": "developing",
      "aggregatedStatus": "in_progress",
      "badges": {
        "issues": 1,
        "tests": "3/5"
      }
    }
  ],
  "edges": [
    {
      "id": "edge_001",
      "sourceNodeId": "node_feature_001",
      "targetNodeId": "node_task_001",
      "relationType": "feature_has_task"
    }
  ]
}
```

说明：

- `status` 为语义状态枚举（如 `developing`、`test_failed`），颜色由前端映射，禁止后端下发颜色字符串（不再使用 `visualStatus: "yellow"` 之类字段）；
- `aggregatedStatus` 为后端计算的子节点状态上卷结果（语义档位枚举：danger / conflict / in_progress / draft / done），同样由前端映射为颜色。
