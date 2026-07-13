# 00_DOCUMENT_INDEX — 文档列表

版本：v0.4

## 根目录

| 文件 | 用途 |
|---|---|
| `../../AGENTS.md` | 仓库根目录中的本地 Agents 最高优先级执行规则（唯一真源） |
| `00_START_HERE.md` | 文档包使用说明和推荐阅读顺序 |
| `00_DOCUMENT_INDEX.md` | 本文件，完整文档列表 |
| `manifest.json` | 机器可读文档清单 |
| `DOCS_CHECKSUMS.sha256` | 文档校验摘要 |

## 01_product

| 文件 | 用途 |
|---|---|
| `01_PRODUCT_BRIEF.md` | 产品定位、初衷、问题定义 |
| `02_PRODUCT_REQUIREMENTS.md` | 完整 PRD |
| `03_SCOPE_AND_MVP_PLAN.md` | 交付范围、非目标、实施阶段（Phase 1~6）计划 |
| `04_USER_STORIES.md` | 人类用户和 Agent 用户故事 |

## 02_architecture

| 文件 | 用途 |
|---|---|
| `01_SYSTEM_ARCHITECTURE.md` | 系统总体架构 |
| `02_DOMAIN_MODEL.md` | 领域对象和关系 |
| `03_COLLABORATION_GRAPH.md` | 研发协作图谱设计 |
| `04_STATUS_MACHINES.md` | 需求、设计、任务、测试、评审状态机 |
| `05_EVENT_AND_TIMELINE_MODEL.md` | 事件模型和时间线 |
| `06_SECURITY_AND_PERMISSION_MODEL.md` | 账户、Key、Agent 身份、权限模型 |
| `07_NON_FUNCTIONAL_REQUIREMENTS.md` | 性能、可靠性、安全性、可维护性要求 |
| `08_REALTIME_COLLABORATION_DESIGN.md` | 实时协作与冲突处理设计（推送、锁与并行编辑） |
| `09_TASK_SPLITTING_DESIGN.md` | 任务拆分与自动化辅助设计 |
| `10_TEST_DATA_ENVIRONMENT_DESIGN.md` | 测试数据与环境管理设计 |
| `11_AGENT_IDENTITY_PERMISSION_DESIGN.md` | Agent 身份、角色与权限设计 |

## 03_backend

| 文件 | 用途 |
|---|---|
| `01_BACKEND_MODULE_DESIGN.md` | 后端模块划分 |
| `02_DATABASE_DESIGN.md` | 数据库设计说明 |
| `03_DATABASE_SCHEMA.sql` | PostgreSQL 参考建表 SQL |
| `04_API_DESIGN.md` | REST API 设计说明 |
| `05_OPENAPI.yaml` | OpenAPI 3.0 机器可读接口规范 |
| `06_AGENT_CONTEXT_API.md` | Agent 上下文包接口规范 |
| `07_STATE_TRANSITION_RULES.md` | 服务端状态流转规则 |
| `08_CONFLICT_DETECTION.md` | 影响范围和冲突检测设计 |
| `09_CI_INTEGRATION.md` | 可信 Runner、Runner Job 与签名 Attestation 规范 |
| `10_MACHINE_ACCEPTANCE.md` | 契约驱动的可信机器验收规范 |

## 04_frontend

| 文件 | 用途 |
|---|---|
| `01_FRONTEND_UX_SPEC.md` | 前端产品交互设计 |
| `02_CANVAS_INTERACTION_SPEC.md` | 无限画布交互规范 |
| `03_NODE_VISUAL_SPEC.md` | 节点颜色、Q 版小人和状态表现 |
| `04_FRONTEND_COMPONENTS.md` | 前端组件拆分 |
| `05_UI_DESIGN_SYSTEM.md` | UI token、信息架构、响应式、可访问性和发布门禁 |

## 05_agent_skill

| 文件 | 用途 |
|---|---|
| `SKILL.md` | 本地 Agent Skill 主说明 |
| `01_AGENT_WORKFLOW_PROTOCOL.md` | Agent 工作流程协议 |
| `02_AGENT_API_CLIENT_SPEC.md` | Agent SDK / Client 设计 |
| `03_AGENT_CONTEXT_PACKAGE_SPEC.md` | Context Package 结构 |
| `04_AGENT_ROLE_PROMPTS.md` | 不同角色 Agent 的提示词模板 |
| `05_AGENT_GUARDRAILS.md` | Agent 安全边界和禁止行为 |
| `config.example.json` | Agent Skill 配置示例 |

## 06_engineering

| 文件 | 用途 |
|---|---|
| `01_IMPLEMENTATION_ROADMAP.md` | 实施路线图 |
| `02_ENGINEERING_TASK_BREAKDOWN.md` | 工程任务拆分 |
| `03_CODING_STANDARDS.md` | 编码规范 |
| `04_REPO_STRUCTURE.md` | 推荐仓库目录结构 |
| `05_CI_CD_AND_QUALITY_GATES.md` | CI、质量门禁和工程检查 |
| `06_OBSERVABILITY.md` | 日志、指标、审计和追踪 |
| `implementation_backlog.yaml` | 机器可读任务清单 |

## 07_testing_acceptance

| 文件 | 用途 |
|---|---|
| `01_TEST_STRATEGY.md` | 测试策略 |
| `02_ACCEPTANCE_CRITERIA.md` | 工程化验收标准 |
| `03_E2E_SCENARIOS.md` | 端到端验收场景 |
| `04_API_TEST_CASES.md` | API 测试用例 |
| `05_ENGINEERING_ACCEPTANCE_CHECKLIST.md` | 工程验收清单 |
| `06_SAMPLE_TEST_DATA.json` | 示例测试数据 |
| `07_ACCEPTANCE_REPORT_TEMPLATE.md` | 验收报告模板 |
| `acceptance_test_matrix.csv` | 机器可读验收测试矩阵 |

## 08_operations

| 文件 | 用途 |
|---|---|
| `01_DEPLOYMENT_GUIDE.md` | 部署说明 |
| `02_LOCAL_DEVELOPMENT_GUIDE.md` | 本地开发说明 |
| `03_BACKUP_AND_RECOVERY.md` | 备份恢复 |
| `04_RUNBOOK.md` | 运维 Runbook |
| `05_OBSERVABILITY.md` | 探针、指标、日志、告警和排障规范 |
| `06_FRONTEND_RELEASE.md` | 前端构建、浏览器、响应式和无障碍发布门禁 |

## 09_templates

| 文件 | 用途 |
|---|---|
| `requirement_template.md` | 需求文档模板 |
| `feature_template.md` | 功能点模板 |
| `design_doc_template.md` | 设计文档模板 |
| `task_contract_template.md` | 任务契约模板 |
| `contract_template.md` | 契约（Contract）模板 |
| `changeset_template.md` | ChangeSet 模板 |
| `test_case_template.md` | 测试用例模板 |
| `test_run_template.md` | 测试执行记录（TestRun）模板 |
| `issue_template.md` | Issue 模板 |
| `review_template.md` | 评审模板 |
| `change_request_template.md` | 变更请求模板 |
| `decision_record_template.md` | 决策记录模板 |

## 10_examples

| 文件 | 用途 |
|---|---|
| `sample_requirement_coupon_payment.md` | 示例需求 |
| `sample_feature_coupon_payment.md` | 示例功能点 |
| `sample_design_coupon_payment.md` | 示例设计 |
| `sample_task_coupon_payment_api.md` | 示例任务契约 |
| `sample_acceptance_e2e.md` | 示例端到端流程 |
