# Agent身份、角色与权限设计

版本：v0.3

> 本文档是 `06_SECURITY_AND_PERMISSION_MODEL.md`（权限主规范）的细化实现文档。权限判定链（① API Key scope → ② ProjectMember 项目角色 → ③ AgentRole 业务规则）、鉴权头规范、scope 命名规则均以 06 号文档为准；本文档仅细化 AgentRole 层的角色定义、动态规则与落地实现。

## 1. 设计目标

建立完善的Agent身份和权限体系：
- Agent身份识别与追溯
- 基于角色的权限控制(RBAC)
- Agent行为审计
- 项目级隔离

## 2. Agent身份模型

### 2.1 三层身份体系

```typescript
// 第一层: 账户 (Account)
interface Account {
  id: string;
  email: string;
  name: string;
  createdAt: string;
  status: 'active' | 'suspended' | 'deleted';
}

// 第二层: API Key
interface ApiKey {
  id: string;
  accountId: string;
  key: string;              // SHA256哈希后存储
  name: string;             // "开发环境Agent Key"
  prefix: string;           // "ak_dev_" 用于识别
  
  // 权限范围
  scopes: string[];         // ["requirement:read", "task:write", ...]
  projectIds: string[];     // 可访问的项目
  
  // 限制
  rateLimit: number;        // 每分钟请求数
  ipWhitelist?: string[];
  
  expiresAt?: string;
  lastUsedAt?: string;
  status: 'active' | 'revoked';
  createdAt: string;
}

// 第三层: Agent Identity (运行时身份)
// 注: 基础字段以 02_DOMAIN_MODEL.md（领域模型）中的 AgentIdentity 定义为准；
// capabilities / experience / stats / currentActivity 为正式运行时字段，
// 任务拆分建议引擎依赖 capabilities / experience / stats 进行任务匹配与推荐，
// 同时用于协作度量等能力。
interface AgentIdentity {
  id: string;
  apiKeyId: string;
  accountId: string;
  
  // Agent信息
  name: string;             // "Developer-Agent-A"
  type: 'human' | 'ai_agent' | 'automation';
  role: AgentRole;
  
  // 能力标签（任务拆分建议引擎依赖）
  capabilities: string[];   // ["java", "spring-boot", "mysql"]
  experience: 'junior' | 'mid' | 'senior' | 'expert';
  
  // 统计信息（由系统运行时聚合，任务拆分建议引擎依赖）
  stats: {
    tasksCompleted: number;
    tasksInProgress: number;
    successRate: number;
    avgTaskDuration: number;
  };
  
  // 当前状态
  status: 'online' | 'offline' | 'busy';
  currentActivity?: {
    type: 'task' | 'review' | 'test';
    targetId: string;
    startedAt: string;
  };
  
  createdAt: string;
  lastSeenAt: string;
}
```

### 2.2 Key生成与管理

**创建API Key**:

```http
POST /api/v1/accounts/{accountId}/api-keys
Content-Type: application/json
Authorization: Bearer {user_session_token}

{
  "name": "Production Agent Key",
  "scopes": [
    "requirement:read",
    "task:read",
    "task:write",
    "task:claim",
    "changeset:write",
    "test:write"
  ],
  "projectIds": ["proj-001", "proj-002"],
  "expiresAt": "2027-07-03T00:00:00Z",
  "rateLimit": 1000
}
```

**响应**:

```json
{
  "keyId": "key-abc123",
  "key": "ak_prod_1a2b3c4d5e6f7g8h9i0j",
  "prefix": "ak_prod_",
  "name": "Production Agent Key",
  "scopes": [...],
  "createdAt": "2026-07-03T10:00:00Z",
  "expiresAt": "2027-07-03T00:00:00Z",
  "warning": "请妥善保存此Key，系统不会再次显示完整Key"
}
```

**Key格式**:

```
ak_prod_1a2b3c4d5e6f7g8h9i0j
│  │    │
│  │    └─ 随机字符串(32字符)
│  └────── 环境标识(prod/dev/test)
└───────── 前缀(api key)
```

### 2.3 Agent Identity注册

首次使用API Key时注册Agent Identity:

```http
POST /api/v1/agent/register
Content-Type: application/json
Authorization: Bearer ak_prod_1a2b3c4d5e6f7g8h9i0j

{
  "name": "Developer-Agent-A",
  "type": "ai_agent",
  "role": "developer",
  "capabilities": ["java", "spring-boot", "mysql", "redis"],
  "experience": "senior",
  "metadata": {
    "model": "claude-opus-4",
    "version": "2.0",
    "platform": "local"
  }
}
```

## 3. 角色与权限

### 3.1 预定义角色

```typescript
enum AgentRole {
  // 分析角色
  ANALYST = 'analyst',           // 需求分析
  ARCHITECT = 'architect',       // 架构设计
  
  // 开发角色
  DEVELOPER = 'developer',       // 开发
  FRONTEND_DEV = 'frontend_dev', // 前端开发
  BACKEND_DEV = 'backend_dev',   // 后端开发
  
  // 质量角色
  TESTER = 'tester',            // 测试
  REVIEWER = 'reviewer',        // 代码评审
  
  // 协调角色
  COORDINATOR = 'coordinator',  // 任务协调
  
  // 管理角色
  MANAGER = 'manager',          // 项目管理
  ADMIN = 'admin'               // 系统管理
}

interface RolePermissions {
  role: AgentRole;
  permissions: Permission[];
  description: string;
}

const ROLE_DEFINITIONS: RolePermissions[] = [
  {
    role: AgentRole.ANALYST,
    permissions: [
      'requirement:create',
      'requirement:read',
      'requirement:update',
      'requirement:submit_for_review',
      'feature:read'
    ],
    description: '负责需求分析与 analysis 阶段提交'
  },
  {
    role: AgentRole.ARCHITECT,
    permissions: [
      'requirement:read',
      'feature:create',
      'feature:read',
      'design:create',
      'design:read',
      'design:update',
      'design:submit_for_review',
      'contract:create',
      'contract:freeze'
    ],
    description: '负责需求设计、契约定义和 Feature 产出'
  },
  {
    role: AgentRole.DEVELOPER,
    permissions: [
      'requirement:read',
      'feature:read',
      'design:read',
      'contract:read',
      'task:read',
      'task:claim',
      'task:update',
      'changeset:create',
      'changeset:submit',
      'issue:update',           // 修复自己名下的Issue (fixing -> resolved)
      'test_case:read'
    ],
    description: '负责任务开发和代码提交'
  },
  {
    role: AgentRole.TESTER,
    permissions: [
      'requirement:read',
      'task:read',
      'test_case:create',
      'test_case:update',
      'test_run:create',
      'test_run:submit',
      'issue:create',
      'issue:verify',           // 验证Issue修复结果 (resolved -> verified)
      'changeset:read'
    ],
    description: '负责测试用例编写和执行'
  },
  {
    role: AgentRole.REVIEWER,
    permissions: [
      'requirement:read',
      'design:read',
      'design:review',
      'task:read',
      'changeset:read',
      'test_case:read',
      'test_run:read',
      'review:create',
      'review:submit',
      'issue:create',
      'issue:verify'            // 验证Issue修复结果 (resolved -> verified)
    ],
    description: '负责代码评审和设计评审'
  },
  {
    role: AgentRole.COORDINATOR,
    permissions: [
      '*:read',  // 可读所有
      'task:assign',
      'task:prioritize',
      'conflict:resolve',
      'issue:assign'
    ],
    description: '负责任务协调和冲突解决'
  },
  {
    role: AgentRole.MANAGER,
    permissions: [
      '*:read',
      'project:create',
      'project:update',
      'requirement:approve',
      'design:approve',
      'task:approve',
      'agent:manage'
    ],
    description: '负责项目管理和审批'
  },
  {
    role: AgentRole.ADMIN,
    permissions: ['*:*'],
    description: '系统管理员，拥有所有权限'
  }
];
```

### 3.2 权限检查

**权限格式**: `resource:action`（与 06 号文档的细粒度命名法一致；`resource:write` 是 `create`+`update` 的粗粒度别名，仅用于 API Key scope）

**资源类型**:
- `requirement`, `feature`, `design`, `contract`, `task`
- `changeset`, `commit`, `test_case`, `test_run`
- `review`, `issue`, `project`, `agent`

**操作类型**:
- `create`, `read`, `update`, `delete`
- `claim`, `submit`, `approve`, `reject`
- `freeze`, `assign`, `review`, `verify`

**权限检查中间件**（实现 06 号文档定义的三层判定链，任何一层拒绝即拒绝）:

```typescript
function requirePermission(permission: string) {
  return async (req: Request, res: Response, next: NextFunction) => {
    // API Key 只从 Authorization: Bearer 头获取（X-API-Key 已废弃）
    const apiKey = extractBearerToken(req.headers['authorization']);
    
    // 0. 验证API Key
    const key = await validateApiKey(apiKey);
    if (!key) {
      return res.status(401).json({ error: 'Invalid API Key' });
    }
    
    // 获取Agent Identity（actor = account_id + api_key_id + agent_identity_id）
    const agent = await getAgentByApiKey(key.id);
    if (!agent) {
      return res.status(403).json({ error: 'Agent not registered' });
    }
    
    // 第①层: API Key scope（能力上限, write=create+update 别名）
    if (!scopeCovers(key.scopes, permission)) {
      return res.status(403).json({
        error: 'Permission denied by key scope',
        required: permission
      });
    }
    
    // 第②层: ProjectMember 项目角色（项目内授权）
    const member = await getProjectMember(agent.accountId, req.projectId);
    if (!member || !projectRoleAllows(member.role, permission)) {
      return res.status(403).json({
        error: 'Permission denied by project role',
        required: permission
      });
    }
    
    // 第③层: AgentRole 业务规则（细粒度 resource:action + 动态规则）
    const hasPermission = await checkAgentRolePermission(agent, permission, req);
    if (!hasPermission) {
      await logUnauthorizedAccess(agent.id, permission, req);
      return res.status(403).json({ 
        error: 'Permission denied by agent role',
        required: permission,
        agentRole: agent.role
      });
    }
    
    // 记录审计日志
    await logAgentAction(agent.id, req.method, req.path);
    
    // 注入上下文
    req.agent = agent;
    req.account = await getAccount(agent.accountId);
    
    next();
  };
}

// 使用示例
app.post('/api/v1/tasks/:id/claim', 
  requirePermission('task:claim'),
  async (req, res) => {
    const task = await claimTask(req.params.id, req.agent.id);
    res.json(task);
  }
);
```

### 3.3 动态权限规则

某些权限需要额外的业务规则检查:

```typescript
interface PermissionRule {
  permission: string;
  check: (agent: AgentIdentity, resource: any, context: any) => Promise<boolean>;
  reason?: string;
}

const PERMISSION_RULES: PermissionRule[] = [
  {
    permission: 'task:update',
    check: async (agent, task) => {
      // 只能更新自己领取的任务
      return task.claimedBy === agent.id;
    },
    reason: '只能更新自己领取的任务'
  },
  {
    permission: 'design:update',
    check: async (agent, design) => {
      // 冻结后不能直接更新
      if (design.status === 'frozen') {
        return false;
      }
      // 或者是设计的创建者
      return design.createdBy === agent.id;
    },
    reason: '冻结后的设计不能直接更新'
  },
  {
    permission: 'review:submit',
    check: async (agent, review, context) => {
      // 不能评审自己的代码
      const changeset = await getChangeset(review.targetId);
      return changeset.submittedBy !== agent.id;
    },
    reason: '不能评审自己提交的代码'
  }
];
```

## 4. 隔离模型

本系统采用"单套部署 = 单团队空间"的隔离模型：

- 一套部署服务一个团队空间，不存在组织（Organization）层级；
- 隔离边界为项目（Project）+ 账户权限：通过 API Key 的 `projectIds` 与 ProjectMember 判定链实现"禁止跨项目读取"（判定链见 06 号文档与本文档 3.2 节）；
- 多组织/多租户、配额计费、企业 SSO、行级安全（RLS）为明确非目标，不在系统设计范围内。

## 5. Agent行为审计

### 5.1 审计日志模型

```typescript
interface AuditLog {
  id: string;
  
  // 谁
  agentId: string;
  agentName: string;
  agentRole: AgentRole;
  accountId: string;
  
  // 做了什么
  action: string;           // "task.claimed", "changeset.submitted"
  resource: string;         // "task"
  resourceId: string;       // "task-001"
  method: string;           // "POST"
  endpoint: string;         // "/api/v1/tasks/task-001/claim"
  
  // 结果
  status: 'success' | 'failed' | 'denied';
  statusCode: number;
  errorMessage?: string;
  
  // 上下文
  requestBody?: any;
  responseBody?: any;
  ipAddress: string;
  userAgent: string;
  
  // 时间
  timestamp: string;
  duration: number;         // 毫秒
  
  // 关联
  projectId?: string;
  taskId?: string;
  
  // 风险标记
  riskLevel?: 'low' | 'medium' | 'high';
  flagged?: boolean;
  flagReason?: string;
}
```

### 5.2 审计范围

**必须审计的操作**:

```typescript
const AUDITED_ACTIONS = [
  // 身份相关
  'agent.register',
  'api_key.create',
  'api_key.revoke',
  
  // 关键资源操作
  'requirement.create',
  'requirement.approve',
  'design.freeze',
  'contract.freeze',
  'contract.change_request',
  
  // 任务操作
  'task.claim',
  'task.complete',
  'task.fail',
  
  // 代码提交
  'changeset.submit',
  
  // 测试
  'test_run.submit',
  'test.failed',
  
  // 评审
  'review.submit',
  'review.approve',
  'review.reject',
  
  // 敏感操作
  'project.delete',
  'requirement.delete',
  'agent.suspend'
];
```

### 5.3 审计查询API

```http
GET /api/v1/audit-logs?agentId=agent-001&action=task.claimed&from=2026-07-01&to=2026-07-03
```

**响应**:

```json
{
  "logs": [
    {
      "id": "audit-001",
      "agentId": "agent-001",
      "agentName": "Developer-A",
      "action": "task.claimed",
      "resourceId": "task-123",
      "status": "success",
      "timestamp": "2026-07-03T10:30:00Z"
    }
  ],
  "total": 45,
  "page": 1,
  "pageSize": 20
}
```

### 5.4 异常行为检测

```typescript
interface AnomalyDetector {
  detect(agent: AgentIdentity, logs: AuditLog[]): Anomaly[];
}

interface Anomaly {
  type: 'rate_limit' | 'permission_probe' | 'data_leak' | 'unusual_pattern';
  severity: 'low' | 'medium' | 'high' | 'critical';
  description: string;
  evidence: any;
  suggestedAction: string;
}

const detectors: AnomalyDetector[] = [
  {
    // 检测1: 短时间内大量权限拒绝
    detect: (agent, logs) => {
      const deniedCount = logs.filter(l => 
        l.status === 'denied' && 
        l.timestamp > Date.now() - 3600000  // 1小时内
      ).length;
      
      if (deniedCount > 10) {
        return [{
          type: 'permission_probe',
          severity: 'high',
          description: `Agent ${agent.name} 在1小时内被拒绝访问${deniedCount}次`,
          evidence: { deniedCount },
          suggestedAction: '可能在探测权限边界，建议审查该Agent'
        }];
      }
      return [];
    }
  },
  {
    // 检测2: 异常高频读取敏感数据
    detect: (agent, logs) => {
      const sensitiveReads = logs.filter(l =>
        l.action.includes('read') &&
        ['api_key', 'account'].includes(l.resource) &&
        l.timestamp > Date.now() - 3600000
      ).length;
      
      if (sensitiveReads > 100) {
        return [{
          type: 'data_leak',
          severity: 'critical',
          description: `Agent ${agent.name} 在1小时内读取敏感数据${sensitiveReads}次`,
          evidence: { sensitiveReads },
          suggestedAction: '立即暂停该Agent并审查操作日志'
        }];
      }
      return [];
    }
  }
];
```

## 6. Agent协作度量

### 6.1 Agent绩效指标

```typescript
interface AgentMetrics {
  agentId: string;
  period: { from: string; to: string };
  
  // 任务指标
  tasks: {
    claimed: number;
    completed: number;
    failed: number;
    abandoned: number;
    avgDuration: number;        // 小时
    successRate: number;        // 0-1
  };
  
  // 质量指标
  quality: {
    testPassRate: number;
    reviewApprovalRate: number;
    issuesCreated: number;
    issuesCaused: number;
    reworkCount: number;
  };
  
  // 协作指标
  collaboration: {
    conflictsDetected: number;
    conflictsResolved: number;
    contextStaleCount: number;
    reviewsSubmitted: number;
    reviewsReceived: number;
  };
  
  // 效率指标
  efficiency: {
    apiCallCount: number;
    avgResponseTime: number;    // 毫秒
    errorRate: number;
    retryRate: number;
  };
}
```

### 6.2 团队协作分析

```http
GET /api/v1/analytics/team-collaboration?projectId=proj-001&period=last_30_days
```

**响应**:

```json
{
  "projectId": "proj-001",
  "period": { "from": "2026-06-03", "to": "2026-07-03" },
  
  "agents": [
    {
      "agentId": "agent-001",
      "name": "Developer-A",
      "role": "developer",
      "tasksCompleted": 15,
      "successRate": 0.93,
      "avgTaskDuration": 4.5
    }
  ],
  
  "collaboration": {
    "totalConflicts": 5,
    "resolvedConflicts": 5,
    "avgResolutionTime": 2.3,
    "crossAgentReviews": 23,
    "pairProgramming": [
      { "agent1": "agent-001", "agent2": "agent-003", "tasks": 3 }
    ]
  },
  
  "bottlenecks": [
    {
      "type": "review_backlog",
      "description": "评审任务积压",
      "count": 8,
      "suggestion": "增加Reviewer Agent"
    }
  ]
}
```

## 7. 数据库Schema

```sql
-- 账户表
CREATE TABLE accounts (
  id VARCHAR(100) PRIMARY KEY,
  email VARCHAR(255) UNIQUE NOT NULL,
  name VARCHAR(200) NOT NULL,
  password_hash VARCHAR(255),
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  status VARCHAR(50) DEFAULT 'active'
);

-- API Key表
CREATE TABLE api_keys (
  id VARCHAR(100) PRIMARY KEY,
  account_id VARCHAR(100) NOT NULL REFERENCES accounts(id),
  key_hash VARCHAR(64) NOT NULL UNIQUE,  -- SHA256
  prefix VARCHAR(20) NOT NULL,
  name VARCHAR(200) NOT NULL,
  scopes TEXT[] NOT NULL,
  project_ids VARCHAR(100)[],
  rate_limit INTEGER DEFAULT 1000,
  ip_whitelist TEXT[],
  expires_at TIMESTAMP,
  last_used_at TIMESTAMP,
  status VARCHAR(50) DEFAULT 'active',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Agent Identity表
CREATE TABLE agent_identities (
  id VARCHAR(100) PRIMARY KEY,
  api_key_id VARCHAR(100) NOT NULL REFERENCES api_keys(id),
  account_id VARCHAR(100) NOT NULL REFERENCES accounts(id),
  name VARCHAR(200) NOT NULL,
  type VARCHAR(50) NOT NULL,
  role VARCHAR(50) NOT NULL,
  capabilities TEXT[],
  experience VARCHAR(50),
  stats JSONB,
  status VARCHAR(50) DEFAULT 'offline',
  current_activity JSONB,
  metadata JSONB,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  last_seen_at TIMESTAMP
);

-- 审计日志表
CREATE TABLE audit_logs (
  id VARCHAR(100) PRIMARY KEY,
  agent_id VARCHAR(100) REFERENCES agent_identities(id),
  agent_name VARCHAR(200),
  agent_role VARCHAR(50),
  account_id VARCHAR(100) REFERENCES accounts(id),
  action VARCHAR(100) NOT NULL,
  resource VARCHAR(100),
  resource_id VARCHAR(100),
  method VARCHAR(10),
  endpoint TEXT,
  status VARCHAR(50) NOT NULL,
  status_code INTEGER,
  error_message TEXT,
  request_body JSONB,
  response_body JSONB,
  ip_address VARCHAR(50),
  user_agent TEXT,
  timestamp TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  duration INTEGER,
  project_id VARCHAR(100),
  task_id VARCHAR(100),
  risk_level VARCHAR(20),
  flagged BOOLEAN DEFAULT FALSE,
  flag_reason TEXT
);

-- 索引
CREATE INDEX idx_api_keys_account ON api_keys(account_id);
CREATE INDEX idx_api_keys_key_hash ON api_keys(key_hash);
CREATE INDEX idx_agent_identities_api_key ON agent_identities(api_key_id);
CREATE INDEX idx_agent_identities_account ON agent_identities(account_id);
CREATE INDEX idx_audit_logs_agent ON audit_logs(agent_id);
CREATE INDEX idx_audit_logs_timestamp ON audit_logs(timestamp DESC);
CREATE INDEX idx_audit_logs_action ON audit_logs(action);
CREATE INDEX idx_audit_logs_resource ON audit_logs(resource, resource_id);
CREATE INDEX idx_audit_logs_flagged ON audit_logs(flagged) WHERE flagged = TRUE;
```
