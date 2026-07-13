# AGENTS.md — 多 Agent 协作开发系统本地实现入口

版本：v0.4
日期：2026-07-13
用途：本文件是给本地 Agents 读取的最高优先级工程执行规则。任何 Agent 在实现本系统前，必须先阅读本文件和 `docs/spec/00_START_HERE.md`。

## 0. 总目标

实现一套“面向多 Agent 并行研发的协作图谱系统”。系统需要把需求、功能点、设计契约、任务契约、代码变更、测试证据、评审结论、变更请求和时间线统一到一个事实源中，并通过 API 与 Agent Skill 暴露给本地/线下 Agents 调用，通过无限画布进行可视化呈现。

本系统的核心不是普通任务看板，而是：

- 统一事实源；
- 版本化上下文；
- 结构化任务契约；
- 可冻结的接口/数据/页面契约；
- 任务领取和并发协作；
- 影响范围声明和冲突检测；
- ChangeSet、测试证据和评审闭环；
- 无限画布可视化；
- 工程化验收测试。

## 1. 本地 Agent 实现顺序

本系统按"一次交付完整端到端系统"交付：按 `docs/spec/01_product/03_SCOPE_AND_MVP_PLAN.md` 的 Phase 顺序实现，全部 Phase 均为交付范围，最终验收以全功能为准。本地 Agent 不要一上来实现 UI 动画。请严格按以下顺序：

1. 阅读 `docs/spec/00_START_HERE.md` 和 `docs/spec/00_DOCUMENT_INDEX.md`。
2. 阅读产品与范围文档：`docs/spec/01_product/`。
3. 阅读架构和领域模型：`docs/spec/02_architecture/`。
4. 优先实现后端核心事实源：
   - Account / API Key / Agent Identity
   - Project / Repository
   - Requirement / Feature / DesignDoc / Contracts
   - TaskContract / ImpactArea / Dependency
   - ChangeSet / Commit
   - TestCase / TestRun / Review / Issue
   - TimelineEvent / CanvasNode / CanvasEdge
5. 实现 API 和状态机，参考：
   - `docs/spec/03_backend/04_API_DESIGN.md`
   - `docs/spec/03_backend/05_OPENAPI.yaml`
   - `docs/spec/03_backend/07_STATE_TRANSITION_RULES.md`
6. 实现 Agent 上下文接口：
   - `GET /api/v1/agent/tasks/{taskId}/context-package`
   - `GET /api/v1/agent/tasks/{taskId}/next-actions`
7. 实现最小前端：
   - 列表页
   - 单需求图谱页
   - 节点详情抽屉
   - Markdown 预览/编辑
8. 实现测试和验收：
   - API 测试
   - 状态机测试
   - 冲突检测测试
   - E2E 流程测试
9. 最后实现无限画布高级体验和 Q 版状态动画（同为正式交付范围，不可省略）。

## 2. 架构约束

- 画布只是协作图谱的可视化投影，不能作为核心事实源。
- 所有文档对象必须版本化。
- 评审必须绑定目标对象版本。
- Agent 领取任务时必须生成上下文快照。
- Agent 提交 ChangeSet 时必须声明基于哪个上下文快照。
- 任务不允许被直接 PATCH 为 done，必须通过 workflow command 完成。
- 测试失败或评审不通过必须生成 Issue。
- 冻结后的 Contract 不允许直接修改，必须走 Change Request。
- 创建类接口必须支持 `Idempotency-Key`。
- 所有关键行为必须写入 TimelineEvent。

## 3. 完整交付范围与核心闭环

系统交付通过标准见：

- `docs/spec/07_testing_acceptance/02_ACCEPTANCE_CRITERIA.md`
- `docs/spec/07_testing_acceptance/05_ENGINEERING_ACCEPTANCE_CHECKLIST.md`

最终验收 = 全部功能通过，不存在分期裁剪。系统必须支持以下完整闭环：

```text
创建需求
 -> 需求分析 -> 对抗评审通过
 -> 需求设计（DesignDoc、API/Data Contract、版本化 Feature 产物）-> 对抗评审通过
 -> 任务拆分（TaskContract、Feature 覆盖、验收标准）-> 对抗评审通过
 -> 每个 Task 分别领取并获取 Context Package
 -> 代码编写、提交 ChangeSet 和 Commit -> 对抗评审通过
 -> 单一测试节点内创建并执行多个测试用例 -> 对抗评审通过
 -> 验收 -> 对抗评审通过并原子完成 Task
 -> 需求完成
```

Feature 是需求设计阶段的版本化结构化产物，不是主画布节点。任何下游节点首次出现都必须等待前序阶段
当前有效批准；打回只更新原节点状态和评审轮次，不创建返工节点。

## 4. 实现时禁止事项

- 不要把需求、设计、任务仅存 Markdown；必须同时保留结构化 JSON。
- 不要让 Agent 直接改任意状态字段；必须走状态命令。
- 不要把 API Key 作为唯一身份；必须同时记录 Account、API Key 和 Agent Identity。
- 不要让画布连线删除底层真实关系；画布层和业务关系层必须分离。
- 不要跳过测试证据和评审版本绑定。
- 不要一开始就沉迷 Q 版动画；先保证协作事实源和验收闭环（但 Q 版动画体系属于正式交付范围，最终必须完成）。

## 5. 推荐技术栈，允许替换但需保持接口契约

推荐：

- 后端：TypeScript + NestJS / Fastify，或 Java + Spring Boot。
- 数据库：PostgreSQL。
- ORM：Prisma / TypeORM / JPA。
- 前端：React + TypeScript。
- 画布：React Flow / tldraw / XYFlow。
- Markdown：MDX / markdown-it / react-markdown。
- 实时：SSE 或 WebSocket。
- 测试：Playwright + API integration tests + unit tests。

如果替换技术栈，不得降低 API、状态机、数据模型和验收标准。

## 6. Agent 分工建议

- `schema-agent`：实现数据库和迁移。
- `api-agent`：实现 REST API 和 OpenAPI 对齐。
- `workflow-agent`：实现状态机、命令接口、幂等和权限。
- `canvas-agent`：实现画布图谱和节点交互。
- `skill-agent`：实现本地 Agent Skill / SDK。
- `test-agent`：实现验收测试、API 测试和 E2E。
- `review-agent`：检查实现是否符合本文档包。

## 7. 完成声明规则

任何 Agent 不得在以下条件未满足时声明系统完成：

- `docs/spec/03_backend/05_OPENAPI.yaml` 中的全部接口已实现。
- `docs/spec/03_backend/03_DATABASE_SCHEMA.sql` 对应核心表已落库或等价实现。
- 所有状态机单元测试通过。
- 至少 5 条核心 E2E 场景通过。
- 任务 Done 规则由服务端强制检查。
- Timeline 可追溯所有关键动作。
- API Key 权限和审计可验证。
