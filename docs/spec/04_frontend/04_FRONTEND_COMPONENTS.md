# 前端组件拆分

版本：v0.3

## 1. 推荐目录

```text
frontend/
  src/
    app/
    pages/
      LoginPage/
      ProjectHome/
      RequirementListPage/
      RequirementCanvas/
      TaskList/
      IssueCenter/
      ReviewCenter/
      AgentActivityPage/
      ApiKeyManagementPage/
      Settings/
    components/
      Canvas/
      NodeCards/
      DetailDrawer/
      MarkdownEditor/
      Timeline/
      StatusBadge/
      AgentAvatar/
      ReviewPanel/
      TestPanel/
      IssuePanel/
    api/
    state/
    types/
    utils/
```

## 2. 核心组件

### CanvasWorkspace

职责：

- 加载画布数据；
- 渲染节点和边；
- 管理缩放、拖动、选择；
- 处理实时事件。

Props：

```ts
type CanvasWorkspaceProps = {
  projectId: string
  requirementId?: string
}
```

### NodeCard

职责：

- 根据 entityType 渲染不同节点；
- 显示状态颜色；
- 显示 Agent 小人；
- 支持折叠/展开。

### DetailDrawer

职责：

- 根据选中节点加载详情；
- 渲染完整 Markdown（画布节点只显示摘要）；
- 显示时间线、评审、测试和 Issue；
- 显示版本历史/提交记录区块（数据来自 GET /timeline，按对象过滤）；
- 提供操作按钮。

Props：

```ts
type DetailDrawerProps = {
  entityType: string          // requirement | task | issue | ...
  entityId: string
  initialMode?: 'view' | 'edit'  // 画布节点双击时传 'edit'
  onClose: () => void
}
```

数据流：

- 按 entityType + entityId 拉取详情与时间线（React Query）；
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

- 展示 Agent / 用户头像与在线状态（响应 agent.online / agent.offline 事件）；
- 支持 Q 版小人四态动画：idle（呼吸）/ busy（敲键盘循环）/ error（顿足冒汗）/ celebrate（跳跃撒花一次性后回 idle），与节点状态绑定（素材与动画规范见 03_NODE_VISUAL_SPEC.md）；
- 用于在线用户头像列表和节点软锁头像展示；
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
claimTask
completeTask
```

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
- 单需求画布；
- 节点详情；
- Markdown 编辑；
- 时间线；
- Issue 中心；
- API Key 管理。
