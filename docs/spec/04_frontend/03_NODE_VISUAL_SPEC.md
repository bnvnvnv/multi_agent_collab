# 节点视觉规范

版本：v0.3

## 1. 节点类型视觉

| 节点 | 图标建议 | 说明 |
|---|---|---|
| Requirement | 旗帜 / 中心圆 | 需求中心 |
| Repository | 代码仓库图标 | Git 仓库 |
| Feature | 拼图 | 功能点 |
| DesignDoc | 文档 | 设计 |
| Contract | 卷轴 / 印章 | 契约 |
| Task | 工具箱 | 开发任务 |
| ChangeSet | 分支 | 代码变更 |
| TestCase | 清单 | 测试用例 |
| TestRun | 放大镜 | 测试执行 |
| Review | 勾选板 | 评审 |
| Issue | 警告 | 问题 |
| ChangeRequest | 闪电 | 变更请求 |
| Decision | 灯泡 | 决策 |

## 2. 颜色规范

前端只接收语义状态枚举，颜色映射在前端完成（禁止后端下发颜色字符串）。六类状态色语义：

| 颜色 | 语义状态 |
|---|---|
| 灰色 | draft（草稿） |
| 黄色 | 各类进行中：developing / in_progress / testing / code_reviewing 等（含待评审） |
| 绿色 | done / approved / frozen / passed |
| 红色 | test_failed / review_failed / changes_requested / problem / 未关闭高危 Issue |
| 橙色 | 冲突（conflict.detected）/ blocked / context_stale |
| 紫色 | 跨需求引用 |
| 黑色边框 | 当前选中（非状态色） |

### 2.1 设计 token 表

以下为一套可用的默认值，均可替换（替换时需整体校验对比度与可访问性）：

| Token | 默认值 | 说明 |
|---|---|---|
| color.status.red | #F0564A | 红：失败/问题 |
| color.status.yellow | #F5B940 | 黄：进行中 |
| color.status.green | #4CAF7D | 绿：完成/通过 |
| color.status.gray | #9AA3AF | 灰：草稿 |
| color.status.orange | #F08A3C | 橙：冲突/阻塞/过期 |
| color.status.purple | #8B6FC9 | 紫：跨需求引用 |
| font.size.title | 14px | 节点标题字号 |
| font.size.body | 12px | 节点正文/摘要字号 |
| font.size.badge | 10px | 徽章字号 |
| node.size.collapsed | 240 x 96 px | 收起态节点尺寸 |
| node.size.expanded | 320 x 180 px | 展开态节点尺寸（与画布数据结构默认值一致） |
| node.radius | 12px | 节点卡片圆角（圆角卡片风格） |
| node.padding | 12px | 卡片内边距 |
| node.gap | 8px | 卡片内区块间距 |
| canvas.node.spacing | >= 40px | 自动布局节点最小间距 |

## 3. Q 版小人状态

| 状态 | 小人表现 |
|---|---|
| 开发中 | 敲键盘 |
| 测试中 | 拿放大镜 |
| 评审中 | 拿清单 |
| 阻塞 | 举牌 “Blocked” |
| 冲突 | 两个小人抢文件 |
| 完成 | 撒花 |
| 失败 | 冒汗 / 红色感叹号 |
| 空闲 | 坐着等待 |

### 3.1 素材规范

- 格式：SVG；
- 尺寸网格：以 48 x 48 px 网格设计，按 24 / 48 / 96 px 三档缩放使用；
- 正式交付四态动画规范：
  - idle：呼吸动画（轻微起伏循环）；
  - busy：敲键盘循环动画；
  - error：顿足/冒汗动画；
  - celebrate：跳跃撒花一次性动画，播放完毕后回 idle；
- 实现方式：CSS transform / SVG 动画，视口外暂停；
- 每个角色 2-3 款小人，角色差异用颜色/帽子区分（如 dev、test、review 各自的配色和帽子）；
- 上表中的其余场景化动作（拿放大镜、举牌、抢文件等）基于四态动画与图标/徽章组合表达。

## 4. 节点卡片布局

### 收起状态

```text
┌────────────────────────────┐
│ [图标] 任务标题              │
│ 状态：开发中  Agent: dev-1  │
│ Issues: 0  Tests: 2/5       │
└────────────────────────────┘
```

### 展开状态

```text
┌────────────────────────────┐
│ 标题                         │
│ 状态 / 负责人 / 更新时间       │
├────────────────────────────┤
│ Markdown 摘要                │
├────────────────────────────┤
│ 影响范围 / 依赖 / 测试 / 评审  │
└────────────────────────────┘
```

## 5. 徽章

节点右上角显示徽章：

- Issue 数量；
- 测试通过比例；
- 评审状态；
- 是否过期；
- 是否冲突；
- 是否跨需求。

## 6. 动画策略

以下动画全部纳入正式交付范围：

- Agent 小人四态动画（idle 呼吸 / busy 敲键盘循环 / error 顿足冒汗 / celebrate 跳跃撒花一次性后回 idle，见 3.1 节）；
- 新事件闪烁 2 秒；
- 红色节点轻微提示；
- 完成节点短暂撒花（celebrate 态）。

动画必须可关闭。

## 7. 可访问性

- 颜色不能作为唯一信息；
- 节点必须有文本状态；
- 红色节点必须显示失败原因入口；
- 键盘可聚焦；
- 对比度满足基本可读性。

## 8. 状态聚合

聚合状态（子节点状态上卷）由后端计算并随节点数据下发（子节点懒加载，前端无全量数据，不在前端聚合）。上卷优先级：

```text
红 > 橙 > 黄 > 灰 > 绿
```

即：

```text
if any child red: red
else if any child orange (conflict/blocked/context_stale): orange
else if any child yellow: yellow
else if any child gray (draft): gray
else if all required child green: green
```

紫色是跨需求引用标记，不参与聚合。

需求节点、功能点节点同理。
