# 研发协作图谱设计

版本：v0.2

## 1. 设计目标

研发协作图谱是系统的核心事实表达。它记录从需求到交付的完整关系。

无限画布展示的内容来自协作图谱。

## 2. 图谱节点类型

| 类型 | 说明 |
|---|---|
| project | 项目 |
| repository | 代码仓库 |
| requirement | 需求 |
| feature | 功能点 |
| design_doc | 设计文档 |
| api_contract | 接口契约 |
| data_contract | 数据契约 |
| page_contract | 页面契约 |
| job_contract | 定时任务契约 |
| integration_contract | 集成契约 |
| task | 任务契约 |
| impact_area | 影响范围 |
| changeset | 变更集 |
| commit | Git commit |
| pull_request | PR/MR |
| test_case | 测试用例 |
| test_run | 测试执行 |
| review | 评审 |
| issue | 问题 |
| change_request | 变更请求 |
| decision | 决策记录 |

## 3. 图谱边类型

| 边类型 | 起点 | 终点 | 含义 |
|---|---|---|---|
| project_contains | project | 任意对象 | 项目包含 |
| requirement_relates_repository | requirement | repository | 需求关联仓库 |
| requirement_has_feature | requirement | feature | 需求拆分出功能点 |
| feature_has_design | feature | design_doc | 功能点设计 |
| design_defines_contract | design_doc | contract | 设计定义契约 |
| feature_has_task | feature | task | 功能点拆分任务 |
| task_implements_contract | task | contract | 任务实现契约 |
| task_declares_impact | task | impact_area | 任务影响范围 |
| task_depends_on_task | task | task | 任务依赖（含依赖子类型，见下） |
| task_conflicts_with_task | task | task | 任务冲突 |
| task_has_changeset | task | changeset | 任务代码变更 |
| changeset_has_commit | changeset | commit | 变更集包含 commit |
| task_has_test_case | task | test_case | 任务测试用例 |
| test_case_has_run | test_case | test_run | 测试执行 |
| review_targets | review | 任意对象 | 评审对象 |
| issue_relates_to | issue | 任意对象 | 问题关联 |
| change_request_affects | change_request | 任意对象 | 变更影响 |
| decision_relates_to | decision | 任意对象 | 决策关联 |

### 3.1 task_depends_on_task 的依赖子类型

`task_depends_on_task` 边携带 `dependency_type` 属性，取值与 09_TASK_SPLITTING_DESIGN.md 对齐：

| 依赖子类型 | 含义 |
|---|---|
| blocks | 强阻塞：B 必须等 A 完成后才能开始 |
| prefers | 建议顺序：B 最好在 A 之后进行，但不强制 |
| shares_resource | 共享资源：A 与 B 操作同一资源，需要协调执行 |
| data_flow | 数据流：A 的输出是 B 的输入 |

## 4. 单需求图谱

```text
Requirement
  ├── Repository
  ├── Feature A
  │   ├── DesignDoc A
  │   │   ├── APIContract
  │   │   └── DataContract
  │   ├── Task A1
  │   │   ├── ImpactArea
  │   │   ├── ChangeSet
  │   │   │   └── Commit
  │   │   ├── TestCase
  │   │   │   └── TestRun
  │   │   ├── Review
  │   │   └── Issue
  │   └── Task A2
  └── Feature B
```

## 5. 图谱投影视图

系统应支持多种视图：

### 5.1 单需求视图

以某个需求为中心，展示完整链路。

### 5.2 问题视图

只显示红色节点：

- 测试失败；
- 评审失败；
- 阻塞；
- 冲突；
- 过期上下文。

### 5.3 任务依赖视图

展示任务依赖和阻塞关系。

### 5.4 测试覆盖视图

展示验收标准到测试用例、测试执行的覆盖关系。

### 5.5 Agent 工作视图

展示不同 Agent 当前领取、处理、提交的任务。

## 6. 图谱查询能力

建议提供 Graph API：

```http
GET /api/v1/graph/requirements/{requirementId}
GET /api/v1/graph/tasks/{taskId}
GET /api/v1/graph/projects/{projectId}/issues
GET /api/v1/graph/projects/{projectId}/conflicts
```

## 7. 图谱一致性规则

- 需求删除后，图谱关系软删除；
- 任务完成前，不允许删除必要测试用例；
- Contract 冻结后，相关任务记录 contract version；
- ChangeRequest 接受后，需要生成影响边；
- Issue 关闭必须记录验证证据；
- CanvasEdge 不能替代图谱业务边。
