# 多 Agent 协作开发系统文档包

版本：v0.3  
日期：2026-07-06

这套文档用于启动本地 Agents 实现一套“多 Agent 并行研发协作系统”。

## 快速开始

1. 本地 Agent 先读取仓库根目录的 [`AGENTS.md`](../../AGENTS.md)（唯一规则真源）。
2. 人类先阅读 [`00_START_HERE.md`](00_START_HERE.md)。
3. 查看完整文档列表：[`00_DOCUMENT_INDEX.md`](00_DOCUMENT_INDEX.md)。
4. 后端实现参考：
   - `03_backend/03_DATABASE_SCHEMA.sql`
   - `03_backend/05_OPENAPI.yaml`
   - `03_backend/07_STATE_TRANSITION_RULES.md`
5. Agent Skill 参考：
   - `05_agent_skill/SKILL.md`
6. 工程验收参考：
   - `07_testing_acceptance/02_ACCEPTANCE_CRITERIA.md`
   - `07_testing_acceptance/05_ENGINEERING_ACCEPTANCE_CHECKLIST.md`

## 文档包目标

让一个本地 Agents 团队可以基于本文档包完成系统实现，并通过工程化验收测试。

## 文件类型

- `.md`：人类和 Agent 可读设计文档；
- `.yaml`：OpenAPI 和工程任务清单；
- `.sql`：数据库结构；
- `.json`：示例数据和配置；
- `.csv`：验收测试矩阵。

## 推荐给 Agent 的启动提示

```text
请读取 AGENTS.md 和 docs/spec/00_START_HERE.md，然后按 docs/spec/06_engineering/implementation_backlog.yaml 按 Phase 顺序实现完整系统（全部 Phase 均为交付范围，验收以全量为准）。
实现必须满足 docs/spec/03_backend/05_OPENAPI.yaml、docs/spec/03_backend/03_DATABASE_SCHEMA.sql 和 docs/spec/07_testing_acceptance/02_ACCEPTANCE_CRITERIA.md。
每完成一个任务，运行相应测试并更新验收状态。
```
