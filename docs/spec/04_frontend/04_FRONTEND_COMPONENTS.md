# 前端组件拆分

版本：v0.6
日期：2026-07-12

## 1. 推荐目录

```text
frontend/
  src/
    pages/
      LoginPage.tsx
      DashboardPage.tsx
      CanvasPage.tsx
      WorkPoolPage.tsx
      RequirementListPage.tsx
      PlanningPage.tsx
      GovernancePage.tsx
      ApiKeyManagementPage.tsx
    components/
      Canvas/
        CanvasWorkspace.tsx
        NodeCard.tsx
        OfficeWorkstation.tsx
      DetailDrawer/
      Timeline/
      StatusBadge/
      AgentAvatar/
      Search/
    api/
    state/
    realtime/
    storage/
    utils/
```

## 2. 核心组件

### CanvasWorkspace

职责：

- 加载画布数据；
- 渲染固定的“需求与方案设计 -> 功能点 -> 编码实现 -> 测试用例 -> 完整验收”投影；
- 对 N 个 Feature 保持 `1 + 4N` 个可见节点和 `4N` 条 `workflow_next`，每个 Feature 与编码、测试、
  验收节点一对一；
- 管理缩放、拖动、选择；
- 处理实时事件和有界节点窗口；
- 新增 Feature 时只应用服务端返回的未锁定节点自动坐标，保持 viewport 和用户锁定坐标；节点拖拽与
  保存布局通过 API 建立位置锁；
- synthetic 阶段节点的点击、双击和键盘操作统一解析服务端 `detailTarget`。
- 鼠标单击与 Enter/Space 调用同一个 activation handler；两条路径同时更新选中节点、阶段轨道和 Drawer，
  Feature 激活后都保留“Requirement 根 + Feature 四节点”的完整分支高亮。

Props：

```ts
type CanvasWorkspaceProps = {
  projectId: string
  requirementId?: string
}
```

### NodeCard

职责：

- 渲染业务主流程阶段，而不是逐个渲染 TaskContract、TestCase、Review 或 Issue；
- 显示阶段名称、状态、评审轮次、证据计数和问题摘要；
- 在“需求与方案设计”根节点展示 Requirement Review 与各 Feature design Gate 的可区分摘要，不渲染
  `design_phase`；编码节点展示所属 Feature 的方案前置 Gate；
- 功能点、编码、测试和验收只有 `effectiveStatus=approved && isCurrent=true` 才渲染完成态；`ready`、
  `reviewing`、stale 和打回各自保留非完成表达，不消费下游状态改写颜色；
- 渲染一至三个 `OfficeWorkstation`；
- 打回、测试失败和返工只更新原节点表达，不生成额外节点。

### OfficeWorkstation

职责：

- 以完整工位表达阶段中的 Agent：坐姿 Q 版人物、椅子、桌面、显示器和键盘缺一不可；
- 支持 idle、busy、error、celebrate 四态，celebrate 播放后回 idle；
- 保持固定尺寸，人员状态变化不能推动节点或画布布局；
- 提供包含 Agent 名称、工种和状态的可访问名称；
- 视口外和 `prefers-reduced-motion` 下暂停非必要动画。

### DetailDrawer

职责：

- 根据选中节点加载详情；
- 渲染完整 Markdown（画布节点只显示摘要）；
- 显示时间线、评审、测试和 Issue；
- Requirement 模式渲染逐 Feature design Gate，并以真实 Feature + design Stage 打开评审；
- Requirement 由侧栏或 reload 深链进入且未携带 Gate props 时，按与 CanvasWorkspace 相同的 query key
  条件加载单需求 Canvas，并从匹配的 Requirement root hydration `designGates`；必须提供加载、错误和重试态；
- Feature 阶段模式分页加载该 Feature 的全部 Agent 工作项和聚合证据，不选择首个 Task；显示“已加载
  X / 共 Y”和 loading/error/retry/load-more，跨页按 ID 去重。未加载完不得把当前页作为全量 Gate 输入；
  用户明确选择工作项后才下钻 Task 证据页；
- 显示版本历史/提交记录区块（数据来自 GET /timeline，按对象过滤）；
- 提供操作按钮。

Props：

```ts
type DetailDrawerProps = {
  entityType: string          // requirement | feature | task | issue | ...；不得传 synthetic phase type
  entityId: string
  featureId?: string          // Feature 阶段评审目标
  reviewStage?: 'feature' | 'design' | 'development' | 'verification' | 'acceptance'
  designGates?: DesignGateSummary[] // 仅 Requirement 聚合根节点
  initialMode?: 'view' | 'edit'  // 画布节点双击时传 'edit'
  onClose: () => void
}
```

数据流：

- 按 entityType + entityId 拉取详情与时间线（React Query）；
- Requirement Gate hydration 只读取 Canvas 投影并复用 React Query 缓存，不建立第二份客户端事实源；
- Feature 聚合模式调用按 `featureId` 过滤且带 `page/pageSize` 的 Task 列表，必须处理跨页返回项、总数、
  是否还有下一页、加载、错误和重试状态；
- 订阅 SSE 事件，收到相关对象事件后失效对应 query；
- 编辑态委托给内部的 MarkdownEditor。

### MarkdownEditor

职责：

- 编辑 Markdown；
- 预览；
- 编辑前获取软锁提示（他人正在编辑时显示其头像与提示，不强制阻止）；
- 保存时带 version；
- 保存冲突（409）时进入三方 diff 视图（基线版本 / 服务端新版本 / 我的修改），支持"基于新版本重新应用我的修改"流程。

Props：

```ts
type MarkdownEditorProps = {
  entityType: string
  entityId: string
  content: string
  version: number             // 乐观锁版本号，保存时带上
  softLock?: {                // 软锁信息，由后端下发
    holderName: string
    holderAvatarUrl?: string
  }
  onSaved: (newVersion: number) => void
  onConflict: (serverContent: string, serverVersion: number) => void
}
```

数据流：

- 进入编辑态时请求/刷新软锁状态并展示提示；
- 保存成功后更新 version 并失效详情 query；
- 保存返回 409 时拉取服务端最新版本，渲染三方 diff，用户确认后基于新版本重新提交。

### TimelinePanel

职责：

- 加载目标对象时间线；
- 按时间倒序或正序展示；
- 支持过滤事件类型；
- 身份解析展示：使用后端返回的解析后身份对象（accountName / agentName / apiKeyLabel），前端永不展示裸 API Key。

Props：

```ts
type TimelinePanelProps = {
  targetType: string          // requirement | task | ...
  targetId: string
  order?: 'asc' | 'desc'
  eventTypes?: string[]       // 过滤，命名见 02_architecture/05 号真源
}
```

数据流：

- 调用 GET /timeline?targetType=&targetId= 分页懒加载；
- 订阅 SSE，对应对象的新事件直接追加到列表（无需整页刷新）。

### StatusBadge

职责：

- 接收语义状态枚举（如 developing / test_failed / approved），在前端映射为状态色与文本；
- 颜色映射遵循 03_NODE_VISUAL_SPEC.md 设计 token，禁止直接消费后端下发的颜色字符串；
- 颜色不作为唯一信息，必须同时显示文本状态（可访问性）。

### AgentAvatar

职责：

- 提供 Q 版人物本体和四态动画，供 `OfficeWorkstation` 组合使用；
- 小尺寸独立使用只限在线主体列表、编辑软锁和账户身份，不得在主画布用孤立头像替代工位；
- 展示名来自后端解析后的身份对象，永不展示裸 API Key。

### ReviewPanel

职责：

- 展示评审列表；
- 新建评审；
- 通过或打回；
- 显示目标版本。

### TestPanel

职责：

- 展示测试用例；
- 展示测试执行；
- 显示失败原因；
- 关联 ChangeSet。

### IssuePanel

职责：

- 展示关联 Issue；
- 状态流转；
- 查看复现命令；
- 关闭验证。

## 3. 状态管理

建议使用：

- React Query / TanStack Query 管理服务端状态；
- Zustand 管理画布局部状态；
- SSE 更新 query cache（实时通道统一为 SSE，浏览器端经 POST /events/stream-token 换取一次性短时 token 连接，断线用 Last-Event-ID 补偿，见 02_CANVAS_INTERACTION_SPEC.md）。

## 4. API Client

前端 API client 应从 OpenAPI 生成或手工封装：

```text
createRequirement
listRequirements
getRequirementGraph
getCanvas
updateCanvasNode
submitReview
getWorkQueue
claimNextWork
completeWorkAssignment
completeTask
```

`WorkItem.extra.assignmentKind` 必须定义为精确联合类型：

```text
task_test | verification_stage_close | acceptance_stage_close | task_complete
```

WorkPool 卡片和领取 Modal 按该字段分派命令：两个 Task 类型链接 Task Context/Gate，两个 stage_close
链接 Feature Stage Gate/Summary。完成 stage_close assignment 后只显示等待独立评审；不得直接调用
`completeTask`。只有 acceptance current/approved 后返回的 `task_complete` 才按
`completeTask → completeWorkAssignment` 执行。

## 5. 错误处理

统一处理：

- 401：跳转登录或 Key 配置；
- 403：无权限；
- 409：版本冲突；
- 422：业务规则失败；
- 500：系统异常。

## 6. 交付页面

必须实现：

- 项目列表；
- 需求列表；
- 单需求办公室主画布；
- Agent 工作池；
- 节点详情；
- Markdown 编辑；
- 时间线；
- 治理中心；
- API Key 管理。
