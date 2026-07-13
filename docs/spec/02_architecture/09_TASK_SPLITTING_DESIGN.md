# 任务拆分与自动化辅助设计

版本：v0.4
日期：2026-07-13

## 1. 设计目标

帮助 Agent 和人类在 Requirement 设计当前批准后完成可审计的任务拆分，包括：
- 基于设计文档自动识别可拆分点
- 把一个 Task 映射到一个或多个 Feature
- 把完成标准和测试要求固化到同一个 TaskContract Revision
- 任务大小和复杂度评估
- 任务优先级推荐
- 任务依赖关系分析

## 2. 任务拆分建议引擎

### 2.1 流程位置与前置门禁

任务拆分是 Requirement 的单一 `split` 阶段，不是 Feature 阶段：

```text
Requirement design 当前批准
 -> 领取 assignmentKind=requirement_split 的执行工作
 -> 生成建议并创建 N 个 Task 草稿
 -> Requirement split 对抗评审
 -> 当前批准后首次派生 N x (代码编写 -> 测试 -> 验收)
```

- Feature 是 Requirement design Revision 的版本化结构化产物，不是画布节点或可领取工作；
- 拆分 Agent 必须先确认 `get_requirement_stage_gate(requirementId, "split").allowed=true`，再精确领取
  `workType=split`、目标为该 Requirement 的执行工作；该 Gate 证明前序 `design` 仍是当前有效批准；
- 建议 API 只返回确定性草案，不创建 Task、ReviewRound 或画布节点；
- 一个 Task 通过 `featureIds` 覆盖一个或多个 Feature。Feature 覆盖、验收标准和任务边界由拆分 Agent 决定，
  不能仅凭建议引擎猜测；
- 每个 Task 自带 `testRequirements`。后续在该 Task 唯一测试节点内落实多个 TestCase/TestRun，不创建独立
  “测试任务”。

### 2.2 可用证据与拒绝语义

建议引擎按以下优先级读取当前 DesignDoc：

1. `structuredJson.apis/tables/pages/jobs` 中的明确 impact 信号；
2. 关联且非 `deprecated` 的 Contract，根据 `contractType` 和 `schemaJson` 语义生成草案。

Markdown 供人类和 Agent 理解设计，但规则引擎不把自然语言标题当成可验证的影响范围。拆分执行必须基于
当前批准的 design snapshot；创建 Task 时还必须绑定该快照中的冻结 Contract active Baseline。

若既没有上述结构化 impact，也没有有效 Contract，接口返回：

```text
409 WORKFLOW_STAGE_EVIDENCE_INCOMPLETE
details.missingConditions = ["structured_design_or_contract"]
```

此时不返回 `strategies/suggestions`，也绝不生成 `src/*`、单一“实现整个设计”等占位草案。Agent 应回到原
Requirement design 节点补齐结构化设计或契约，并重新通过当前 design 评审，而不是绕过门禁手工采纳占位任务。

### 2.3 草案契约

```typescript
interface TaskDraft {
  taskName: string;
  description: string;
  goal: string;
  boundary: { inScope: string[]; outOfScope: string[] };
  completionCriteria: string[];
  testRequirements: string[];
  estimatedComplexity: 'simple' | 'medium' | 'complex';
  estimatedHours: number;
  impactAreas: Array<{
    areaType: 'api' | 'class' | 'table' | 'page' | 'job' | 'config' | 'path';
    areaKey: string;
    changeType: 'create' | 'modify' | 'delete' | 'read';
  }>;
  dependencies: string[];
  suggestedDependencies: string[];
  reasoning: string;
}
```

`TaskDraft` 故意不携带 `featureIds`、仓库 path 或 Contract Baseline：这些关系必须由持有 split assignment 的
Agent 根据完整 design snapshot 显式确认。语义 ImpactArea 可以用于创建 draft，但提交 split 评审前，每个 Task
还必须至少包含一个非 `read` 的安全仓库 path、非空测试要求及冻结 Contract Baseline。
草案中的“通过代码评审”专指 Task development ReviewRound 当前批准；ChangeSet 提交不创建第二个审核轮次。

### 2.4 识别规则

- 结构化 `tables` 生成表结构任务；`apis` 生成接口任务并依赖表结构任务；`pages` 生成页面任务并依赖接口
  任务；`jobs` 生成调度任务；
- `contractType=data` 只有在 category/schema 出现数据库强信号时才生成迁移任务。JSON Schema、manifest、
  message 等保守生成本地数据模型任务；
- `contractType=integration` 只有在出现 remote/HTTP/gRPC/Webhook 等强信号时才生成外部 Client/config；
  CLI、local/in-process 分别生成本地命令行或 Adapter 任务；
- `by_data` 和迁移依赖根据最终草案中真实 `table` ImpactArea 推导，不能只看 Contract 大类；
- 结构化 impact 来源的置信度为 `0.9`，Contract 语义来源为 `0.8`；无可靠来源时拒绝，不返回低质量建议。

### 2.5 拆分 API

```http
POST /api/v1/design-docs/{designId}/suggest-split
Content-Type: application/json

{
  "strategy": "auto",  // auto | by_api | by_data | by_page | by_layer | by_feature
  "maxTaskComplexity": "medium",
  "preferParallel": true
}
```

成功响应的 `data`（下例省略统一成功信封）：

```json
{
  "designDocId": "design-001",
  "designVersion": 3,
  "strategies": [
    {
      "strategy": "by_api",
      "confidence": 0.9,
      "taskCount": 1,
      "parallelizable": false,
      "suggestions": [
        {
          "taskName": "实现接口「Coupon verify」",
          "description": "按契约实现核销接口，包括参数校验、业务逻辑与错误处理",
          "goal": "按契约实现核销接口，包括参数校验、业务逻辑与错误处理",
          "boundary": { "inScope": ["Coupon verify 接口实现"], "outOfScope": ["其他接口"] },
          "completionCriteria": ["实现代码通过全部关联测试用例", "通过代码评审"],
          "testRequirements": ["覆盖正常路径、边界条件与失败路径", "保存可追溯测试证据"],
          "estimatedComplexity": "medium",
          "estimatedHours": 6,
          "impactAreas": [
            { "areaType": "api", "areaKey": "POST:/api/coupons/verify", "changeType": "create" }
          ],
          "dependencies": [],
          "suggestedDependencies": [],
          "reasoning": "结构化 API 设计 -> 独立接口任务"
        }
      ]
    }
  ],
  "recommended": "by_api"
}
```

### 2.6 Agent 使用示例

```python
# 前序 design 当前批准后，先领取精确的 Requirement split 工作
gate = client.get_requirement_stage_gate(requirement_id, "split")
assert gate["allowed"]
claim = client.claim_next_work(project_id, work_types=["split"], target_id=requirement_id)
assert claim["item"]["extra"]["assignmentKind"] == "requirement_split"

# 再调用拆分建议
response = client.post(
    f"/api/v1/design-docs/{design_id}/suggest-split",
    json={"strategy": "auto"}
)

suggestions = response.json()["strategies"][0]["suggestions"]

# Agent 为每个建议显式选择一个或多个 Feature，并补充 path 与冻结 Baseline
for suggestion in suggestions:
    task = client.create_task(
        project_id=project_id,
        requirement_ids=[requirement_id],
        feature_ids=covered_feature_ids[suggestion["taskName"]],
        design_doc_ids=[design_id],
        title=suggestion["taskName"],
        goal=suggestion["goal"],
        boundary=suggestion["boundary"],
        impact_areas=suggestion["impactAreas"] + [writable_path_by_task[suggestion["taskName"]]],
        completion_criteria=suggestion["completionCriteria"],
        test_requirements=suggestion["testRequirements"],
        contract_baseline_ids=baseline_ids_by_task[suggestion["taskName"]],
    )
```

`dependencies/suggestedDependencies` 在建议中是草案名称。批量创建后应先建立名称到 Task id 的映射，再通过
Task dependency API 绑定真实 id，不能把名称伪装成 id。全部 Task 完整后，提交唯一 Requirement split
ReviewRound；不得逐 Task 创建 TaskContract 评审。

## 3. 任务复杂度评估

### 3.1 评估维度

```typescript
interface ComplexityAssessment {
  overall: 'simple' | 'medium' | 'complex' | 'epic';
  score: number;  // 0-100
  dimensions: {
    codeLines: number;
    apiCount: number;
    tableCount: number;
    integrationCount: number;
    businessRuleCount: number;
    testCaseCount: number;
  };
  estimatedHours: number;
  recommendedAgentType: 'junior' | 'senior' | 'specialist';
  risks: string[];
}
```

### 3.2 评估规则

**简单任务** (score < 30):
- 单个API或单表CRUD
- 无复杂业务逻辑
- 少于200行代码
- 测试用例 < 5个

**中等任务** (30 <= score < 60):
- 2-3个API或多表关联
- 有一定业务规则
- 200-500行代码
- 测试用例 5-15个

**复杂任务** (60 <= score < 80):
- 多个API和复杂数据模型
- 涉及外部集成
- 500-1000行代码
- 测试用例 15-30个

**史诗任务** (score >= 80):
- 需要进一步拆分
- 不建议单个Agent完成

### 3.3 复杂度计算API

```http
POST /api/v1/tasks/assess-complexity
Content-Type: application/json

{
  "description": "实现优惠券核销API，包括库存扣减、并发控制、事务管理",
  "impactAreas": [
    { "areaType": "api", "areaKey": "POST:/api/coupon/verify", "changeType": "create" },
    { "areaType": "table", "areaKey": "coupon_inventory", "changeType": "modify" },
    { "areaType": "table", "areaKey": "coupon_verify_record", "changeType": "create" }
  ],
  "designDocId": "design-001"
}
```

**响应**:

```json
{
  "overall": "medium",
  "score": 52,
  "dimensions": {
    "codeLines": 350,
    "apiCount": 1,
    "tableCount": 2,
    "integrationCount": 0,
    "businessRuleCount": 3,
    "testCaseCount": 8
  },
  "estimatedHours": 6,
  "recommendedAgentType": "senior",
  "risks": [
    "需要处理并发场景",
    "涉及分布式事务"
  ]
}
```

## 4. 任务优先级推荐

### 4.1 优先级因素

```typescript
interface PriorityFactors {
  businessValue: number;      // 业务价值 (1-10)
  urgency: number;            // 紧急度 (1-10)
  riskLevel: number;          // 风险等级 (1-10)
  blockingOthers: boolean;    // 是否阻塞其他任务
  dependencyCount: number;    // 被依赖次数
  estimatedCost: number;      // 预估成本
}

interface PriorityScore {
  score: number;              // 综合得分 (0-100)
  level: 'critical' | 'high' | 'medium' | 'low';
  reasoning: string;
  suggestedOrder: number;
}
```

### 4.2 优先级计算公式

各因子量纲不同（1-10 打分、布尔值、次数、工时），必须先归一化到 0-100，再按权重（权重合计为 1）加权求和，保证综合得分落在 0-100 区间、`critical`（>= 80）阈值可达：

```typescript
function calculatePriority(factors: PriorityFactors): PriorityScore {
  // 第一步: 各因子归一化到 0-100
  const businessValueN = factors.businessValue * 10;               // 1-10 -> 10-100
  const urgencyN       = factors.urgency * 10;                     // 1-10 -> 10-100
  const blockingN      = factors.blockingOthers ? 100 : 0;         // 布尔 -> 0/100
  const dependencyN    = Math.min(factors.dependencyCount * 20, 100); // 每被依赖1次+20, 封顶100
  const riskN          = (10 - factors.riskLevel) * 10;            // 风险越低得分越高, 0-90
  const costN          = Math.min(factors.estimatedCost, 100);     // 预估工时, 截断到 0-100

  // 第二步: 加权求和 (0.30+0.25+0.20+0.15+0.10 = 1.00), 成本作为小权重惩罚项
  const score =
    businessValueN * 0.30 +
    urgencyN       * 0.25 +
    blockingN      * 0.20 +
    dependencyN    * 0.15 +
    riskN          * 0.10 -
    costN          * 0.05;

  const level = 
    score >= 80 ? 'critical' :
    score >= 60 ? 'high' :
    score >= 40 ? 'medium' : 'low';
    
  return { score, level, ... };
}
```

### 4.3 批量优先级排序API

```http
POST /api/v1/tasks/prioritize
Content-Type: application/json

{
  "taskIds": ["task-001", "task-002", "task-003"],
  "context": {
    "deadline": "2026-07-15",
    "availableAgents": 3,
    "preferParallel": true
  }
}
```

**响应**（得分按 4.2 归一化公式计算）:

```json
{
  "prioritized": [
    {
      "taskId": "task-002",
      "title": "优惠券核销API",
      "priority": {
        "score": 85,
        "level": "critical",
        "factors": {
          "businessValue": 9,
          "urgency": 9,
          "blockingOthers": true,
          "dependencyCount": 3,
          "riskLevel": 3,
          "estimatedCost": 6
        },
        "reasoning": "阻塞3个下游任务，业务价值高。归一化加权: 90*0.30 + 90*0.25 + 100*0.20 + 60*0.15 + 70*0.10 - 6*0.05 = 85.2 ≈ 85",
        "suggestedOrder": 1
      }
    },
    {
      "taskId": "task-001",
      "title": "数据库迁移",
      "priority": {
        "score": 75,
        "level": "high",
        "factors": {
          "businessValue": 8,
          "urgency": 8,
          "blockingOthers": true,
          "dependencyCount": 2,
          "riskLevel": 5,
          "estimatedCost": 4
        },
        "reasoning": "基础设施任务，无法并行开发。归一化加权: 80*0.30 + 80*0.25 + 100*0.20 + 40*0.15 + 50*0.10 - 4*0.05 = 74.8 ≈ 75",
        "suggestedOrder": 2
      }
    }
  ],
  "parallelGroups": [
    ["task-002", "task-003"]  // 可并行执行
  ]
}
```

## 5. 任务依赖关系分析

### 5.1 依赖类型

```typescript
type DependencyType = 
  | 'blocks'           // 强阻塞: B必须等A完成
  | 'prefers'          // 建议顺序: B最好在A之后
  | 'shares_resource'  // 共享资源: 需要协调
  | 'data_flow';       // 数据流: A的输出是B的输入
```

以上依赖类型与协作图谱（03 号文档）的边类型映射：任务依赖统一落在 `task_depends_on_task` 这一种业务边上，具体类型（blocks/prefers/shares_resource/data_flow）作为该边的 `dependency_type` 属性携带，不新增边类型。

### 5.2 自动依赖检测

**检测规则**:

```typescript
// 规则1: 数据依赖
if (taskA.impactAreas.includes({ type: 'table', operation: 'create' }) &&
    taskB.impactAreas.includes({ type: 'table', operation: 'modify', resource: sameTable })) {
  createDependency(taskA, taskB, 'blocks');
}

// 规则2: API依赖
if (taskA.impactAreas.includes({ type: 'api', operation: 'create', resource: apiX }) &&
    taskB.description.includes(`调用${apiX}`)) {
  createDependency(taskA, taskB, 'blocks');
}

// 规则3: 层次依赖
if (taskA.layer === 'data' && taskB.layer === 'service') {
  createDependency(taskA, taskB, 'prefers');
}
```

### 5.3 依赖图可视化数据

```http
GET /api/v1/features/{featureId}/dependency-graph
```

**响应**:

```json
{
  "nodes": [
    {
      "id": "task-001",
      "title": "数据库迁移",
      "status": "done",
      "complexity": "simple"
    },
    {
      "id": "task-002",
      "title": "核销API",
      "status": "in_progress",
      "complexity": "medium"
    }
  ],
  "edges": [
    {
      "from": "task-001",
      "to": "task-002",
      "type": "blocks",
      "reason": "任务2需要任务1创建的表结构"
    }
  ],
  "criticalPath": ["task-001", "task-002", "task-005"],
  "parallelizable": [
    ["task-003", "task-004"]
  ]
}
```

## 6. 任务模板库

### 6.1 常见任务模板

```json
{
  "items": [
    {
      "id": "template-uuid",
      "key": "api-endpoint",
      "name": "API 接口实现",
      "category": "api",
      "description": "实现单个 API 接口，包括参数校验、业务逻辑与错误处理",
      "goalTemplate": "实现接口 {method} {endpoint}",
      "boundaryTemplate": {
        "inScope": ["{endpoint} 接口实现", "参数校验与错误处理"],
        "outOfScope": ["前端页面", "历史数据迁移"]
      },
      "completionCriteriaTemplate": ["接口通过全部必测用例", "通过代码评审"],
      "impactAreaTemplate": [
        { "areaType": "api", "areaKey": "{method}:{endpoint}", "changeType": "create" },
        { "areaType": "class", "areaKey": "{entity}Controller", "changeType": "create" }
      ],
      "estimatedHours": 4
    }
  ],
  "total": 3,
  "page": 1,
  "pageSize": 20
}
```

### 6.2 使用模板创建任务

```http
POST /api/v1/tasks/from-template
Content-Type: application/json

{
  "templateId": "api-endpoint",
  "featureId": "feat-001",
  "variables": {
    "endpoint": "/api/coupon",
    "entity": "Coupon"
  }
}
```

模板端点是单 Feature 快速起草入口，只有 Requirement design 当前批准后可调用。它不会替代完整 split
契约：多 Feature Task 应在 draft 状态通过 `PATCH /tasks/{id}` 原子替换 `featureIds`；提交 split 评审前还要
补齐 `testRequirements`、安全可写 path 和 Contract Baseline。

## 7. 智能任务推荐

### 7.1 推荐可领取任务

基于Agent能力推荐最合适的任务:

```http
GET /api/v1/agent/recommended-tasks
Authorization: Bearer <API_KEY>
```

**推荐算法**:

```typescript
function recommendTasks(agent: AgentProfile, availableTasks: Task[]): Task[] {
  return availableTasks
    .filter(task => task.status === 'ready')
    .filter(task => !task.blockedBy || allBlockersResolved(task))
    .map(task => ({
      task,
      score: calculateMatchScore(agent, task)
    }))
    .sort((a, b) => b.score - a.score)
    .slice(0, 5);
}

function calculateMatchScore(agent: AgentProfile, task: Task): number {
  let score = 0;
  
  // 技能匹配
  const skillMatch = intersection(agent.skills, task.requiredSkills).length;
  score += skillMatch * 20;
  
  // 复杂度匹配
  if (agent.experience === 'senior' && task.complexity === 'complex') {
    score += 15;
  }
  
  // 历史表现
  if (agent.successfulTasksInSameArea > 0) {
    score += 10;
  }
  
  // 优先级
  score += task.priority.score * 0.3;
  
  return score;
}
```

**响应**:

```json
{
  "recommended": [
    {
      "taskId": "task-002",
      "title": "优惠券核销API",
      "matchScore": 85,
      "matchReasons": [
        "你擅长Java和Spring Boot",
        "你最近完成过类似的支付API任务",
        "任务优先级高"
      ],
      "estimatedTime": "6小时",
      "priority": "high"
    }
  ]
}
```

## 8. 任务拆分评审

### 8.1 拆分质量检查

系统应自动检查任务拆分是否合理:

```typescript
interface SplitQualityCheck {
  issues: Array<{
    type: 'too_large' | 'too_small' | 'unclear_boundary' | 'missing_dependency' | 'duplicate_impact';
    taskId: string;
    severity: 'error' | 'warning' | 'info';
    message: string;
    suggestion: string;
  }>;
  overallQuality: 'good' | 'acceptable' | 'poor';
}
```

**检查规则**:

- 单个任务预估超过 16 工作小时（2 个工作日） → `too_large`
- 任务影响少于1个资源 → `too_small`
- 多个任务修改同一资源但无依赖声明 → `missing_dependency`
- 两个任务的影响范围完全相同 → `duplicate_impact`

### 8.2 拆分评审API

```http
POST /api/v1/features/{featureId}/validate-split
```

**响应**:

```json
{
  "overallQuality": "acceptable",
  "issues": [
    {
      "type": "too_large",
      "taskId": "task-001",
      "severity": "warning",
      "message": "任务预估24小时，超过16工作小时（2个工作日）上限，建议进一步拆分",
      "suggestion": "可以拆分为'数据库迁移'和'API实现'两个任务"
    }
  ],
  "metrics": {
    "avgTaskSize": 8,
    "maxTaskSize": 24,
    "parallelizableRatio": 0.6
  }
}
```

## 9. Agent 工作流集成

### 9.1 拆分工作流

1. 确认 Requirement `split` Gate，并领取 `assignmentKind=requirement_split` 的唯一执行工作；
2. 读取当前 design snapshot、Feature、冻结 Contract Baseline 和仓库 code map；
3. 调用 `suggest-split`。若返回 `WORKFLOW_STAGE_EVIDENCE_INCOMPLETE`，回到原 design 节点补证据；
4. 对每个建议显式选择 `featureIds`，补齐 path、Baseline、完成标准和 `testRequirements` 后创建 Task；
5. 用真实 Task id 建立依赖，并对每个被覆盖 Feature 运行 `validate-split`；
6. 所有 Feature 有覆盖且每个 Task 契约完整后，提交唯一 Requirement split ReviewRound；
7. 只有 split 当前批准后，Task 才进入 `ready` 并首次派生代码编写节点。

## 10. 数据库扩展

在`tasks`表中增加拆分相关字段:

```sql
ALTER TABLE tasks ADD COLUMN estimated_complexity VARCHAR(20);
ALTER TABLE tasks ADD COLUMN estimated_hours DECIMAL(5,2);
ALTER TABLE tasks ADD COLUMN recommended_agent_type VARCHAR(50);
ALTER TABLE tasks ADD COLUMN priority_score INTEGER;
ALTER TABLE tasks ADD COLUMN created_from_template VARCHAR(100);
ALTER TABLE tasks ADD COLUMN split_reasoning TEXT;
```

任务依赖关系不新增表，直接使用领域模型（02 号文档）中既有的 TaskDependency 对象持久化：`dependency_type` 取值为 `blocks` / `prefers` / `shares_resource` / `data_flow`，并通过协作图谱的 `task_depends_on_task` 边（携带 `dependency_type` 属性）对外呈现。
