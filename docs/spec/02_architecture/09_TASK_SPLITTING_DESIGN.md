# 任务拆分与自动化辅助设计

版本：v0.2

## 1. 设计目标

帮助Agent和人类更好地拆分任务，包括：
- 基于设计文档自动识别可拆分点
- 任务大小和复杂度评估
- 任务优先级推荐
- 任务依赖关系分析

## 2. 任务拆分建议引擎

### 2.1 基于设计文档的拆分点识别

**输入**: 设计文档Markdown + 结构化JSON

**识别规则**:

```typescript
interface SplitSuggestion {
  type: 'by_api' | 'by_data' | 'by_page' | 'by_layer' | 'by_feature';
  confidence: number;
  suggestions: Array<{
    taskName: string;
    description: string;
    estimatedComplexity: 'simple' | 'medium' | 'complex';
    impactAreas: ImpactArea[];
    dependencies: string[];
    reasoning: string;
  }>;
}
```

**拆分策略**:

#### 策略1: 按API拆分

设计文档中每个API接口对应一个或多个任务：

```markdown
## API设计

### POST /api/coupon/verify
优惠券核销接口

### GET /api/coupon/available
查询可用优惠券

### POST /api/coupon/revoke
优惠券撤销
```

**识别结果**:

```json
{
  "type": "by_api",
  "confidence": 0.95,
  "suggestions": [
    {
      "taskName": "实现优惠券核销API",
      "description": "实现POST /api/coupon/verify接口，包括参数校验、库存扣减、核销记录",
      "estimatedComplexity": "medium",
      "impactAreas": [
        { "type": "api", "resource": "/api/coupon/verify", "operation": "create" },
        { "type": "class", "resource": "CouponVerifyService", "operation": "create" },
        { "type": "table", "resource": "coupon_verify_record", "operation": "modify" }
      ],
      "dependencies": [],
      "reasoning": "独立API端点，无明显依赖"
    }
  ]
}
```

#### 策略2: 按数据层拆分

```markdown
## 数据设计

### 表: coupon_inventory
优惠券库存表

### 表: coupon_verify_record
核销记录表

### 表: coupon_user_binding
用户绑定表
```

**识别结果**: 仅当结构化契约明确描述关系数据库表时，建议拆分为"数据库迁移任务"和"业务逻辑任务"。
`contractType=data` 只是契约大类，不能单独证明需要数据库迁移。

数据契约按以下优先级判定：

1. 显式 category/kind/subtype：`database` / `relational` / `sql` 等判为数据库；
   `json_document` / `json_schema` / `document` / `manifest` / `message` 等判为本地数据模型；
2. Schema 结构：`table` / `tableName` / `tables` / `ddl` / `migration`，或 columns 与主键/索引组合，
   才是数据库强信号；
3. JSON Schema（`$schema`、`jsonSchema`、`properties`）以及无数据库强信号的 data 契约，保守建议为
   数据结构、解析、校验与序列化任务，不生成 table impact area 或迁移依赖。

#### 策略3: 按分层架构拆分

```markdown
## 实现层次

- Controller层: 接口定义和参数校验
- Service层: 业务逻辑
- Repository层: 数据访问
- Integration层: 外部调用（支付网关）
```

**识别结果**: 4个任务，有明确的依赖关系

#### 策略4: 按集成边界语义拆分

`contractType=integration` 同样只是大类，不能默认等同于第三方网络集成：

- `category=external/remote/third_party`，或出现 `baseUrl`、远程 endpoint、HTTP/gRPC/Webhook 等传输信号时，
  生成外部 Client、运行配置和联调任务；
- `category=cli`，或出现 `entrypoint`、`argv`、`stdin/stdout/stderr`、`exitCodes` 等结构时，生成本地
  CLI 边界任务，不生成 Client 或 `application.yml` impact area；
- `category=local/in_process/library` 或明确 `network=false` 时，生成本地 Adapter/模块边界任务；
- 缺少远程信号的模糊 integration 契约使用中性"集成边界"建议，不臆测外部系统和配置。

分类优先级为"显式 category > schema 结构信号 > 保守回退"。`by_data` 策略和迁移前置依赖必须根据
最终草案中真实的 `table` impact area 推导，而不是根据原始 contract type 推导；同理，真实 API 契约
仍生成 API 建议，真实数据库和外部系统契约仍保留原有 migration / Client+config 建议。

### 2.2 拆分API

```http
POST /api/v1/design-docs/{designId}/suggest-split
Content-Type: application/json

{
  "strategy": "auto",  // auto | by_api | by_data | by_layer
  "maxTaskComplexity": "medium",
  "preferParallel": true
}
```

**响应**:

```json
{
  "designId": "design-001",
  "designVersion": 3,
  "strategies": [
    {
      "strategy": "by_api",
      "confidence": 0.95,
      "taskCount": 3,
      "parallelizable": true,
      "suggestions": [...]
    },
    {
      "strategy": "by_layer",
      "confidence": 0.80,
      "taskCount": 4,
      "parallelizable": false,
      "suggestions": [...]
    }
  ],
  "recommended": "by_api"
}
```

### 2.3 Agent使用示例

```python
# Agent调用拆分建议
response = client.post(
    f"/api/v1/design-docs/{design_id}/suggest-split",
    json={"strategy": "auto"}
)

suggestions = response.json()["strategies"][0]["suggestions"]

# Agent基于建议创建任务
# 注: goal / boundary / completionCriteria 为任务契约必填字段 (与 02 号领域模型的任务契约模型对齐)
for suggestion in suggestions:
    task = client.post("/api/v1/tasks", json={
        "featureId": feature_id,
        "title": suggestion["taskName"],
        "description": suggestion["description"],
        "goal": suggestion["description"],
        "boundary": {
            "inScope": [area["resource"] for area in suggestion["impactAreas"]],
            "outOfScope": ["其他优惠券接口", "前端页面改动"]
        },
        "completionCriteria": [
            "实现代码通过全部关联测试用例",
            "通过代码评审"
        ],
        "estimatedComplexity": suggestion["estimatedComplexity"],
        "impactAreas": suggestion["impactAreas"],
        "dependencies": suggestion["dependencies"]
    })
```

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
    { "type": "api", "resource": "/api/coupon/verify" },
    { "type": "table", "resource": "coupon_inventory" },
    { "type": "table", "resource": "coupon_verify_record" }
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
  "templates": [
    {
      "id": "template-api-crud",
      "name": "CRUD API实现",
      "description": "实现标准的增删改查API",
      "impactAreaTemplate": [
        { "type": "api", "resource": "{endpoint}", "operation": "create" },
        { "type": "class", "resource": "{entity}Controller", "operation": "create" },
        { "type": "class", "resource": "{entity}Service", "operation": "create" }
      ],
      "testCaseTemplate": [
        "测试创建成功",
        "测试创建参数校验",
        "测试查询分页",
        "测试更新",
        "测试删除"
      ],
      "estimatedComplexity": "simple",
      "estimatedHours": 4
    },
    {
      "id": "template-integration",
      "name": "外部系统集成",
      "description": "集成第三方服务或内部系统",
      "impactAreaTemplate": [
        { "type": "class", "resource": "{system}Client", "operation": "create" },
        { "type": "config", "resource": "application.yml", "operation": "modify" }
      ],
      "testCaseTemplate": [
        "测试正常调用",
        "测试超时处理",
        "测试重试机制",
        "测试降级策略"
      ],
      "estimatedComplexity": "medium",
      "estimatedHours": 6
    }
  ]
}
```

### 6.2 使用模板创建任务

```http
POST /api/v1/tasks/from-template
Content-Type: application/json

{
  "templateId": "template-api-crud",
  "featureId": "feat-001",
  "variables": {
    "endpoint": "/api/coupon",
    "entity": "Coupon"
  }
}
```

自动生成任务描述和影响范围。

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

## 9. Agent工作流集成

### 9.1 拆分工作流

```python
# Step 1: Agent查看设计文档
design = client.get(f"/api/v1/design-docs/{design_id}")

# Step 2: 请求拆分建议
suggestions = client.post(
    f"/api/v1/design-docs/{design_id}/suggest-split",
    json={"strategy": "auto"}
).json()

# Step 3: Agent与人类确认拆分方案
print("建议拆分为以下任务:")
for i, task in enumerate(suggestions["strategies"][0]["suggestions"]):
    print(f"{i+1}. {task['taskName']} (复杂度: {task['estimatedComplexity']})")

confirmed = input("是否确认此拆分方案? (y/n): ")

# Step 4: 批量创建任务 (goal / boundary / completionCriteria 为任务契约必填字段, 与 02 号领域模型对齐)
if confirmed == 'y':
    for suggestion in suggestions["strategies"][0]["suggestions"]:
        task = client.post("/api/v1/tasks", json={
            "featureId": feature_id,
            "title": suggestion["taskName"],
            "description": suggestion["description"],
            "goal": suggestion["description"],
            "boundary": {
                "inScope": [area["resource"] for area in suggestion["impactAreas"]],
                "outOfScope": []
            },
            "completionCriteria": [
                "实现代码通过全部关联测试用例",
                "通过代码评审"
            ],
            "impactAreas": suggestion["impactAreas"]
        }).json()
        print(f"已创建任务: {task['id']}")
        
# Step 5: 验证拆分质量
validation = client.post(
    f"/api/v1/features/{feature_id}/validate-split"
).json()

if validation["issues"]:
    print("发现以下问题:")
    for issue in validation["issues"]:
        print(f"- {issue['message']}")
```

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
