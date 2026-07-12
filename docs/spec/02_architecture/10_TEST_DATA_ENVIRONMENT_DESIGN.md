# 测试数据与环境管理设计

版本：v0.2

> 实现说明（2026-07-11）：当前权威 Provider 为 `docker-postgres`。环境记录是资源槽；claim
> 会实际启动并健康检查 PostgreSQL 容器，release/租约回收会实际销毁容器。数据库凭证使用
> AES-256-GCM 加密保存并绑定 environment id + generation，只能按租约领取一次。未配置 Provider
> 时所有外部操作 fail-closed。PostgreSQL 容器不发布宿主端口，后端和 Runner 通过带受管标签的
> internal bridge 访问；同幂等键并发 claim 会等待首个操作并回放同一结果。该 Provider 不支持
> 外部服务 Mock，带 mocks 的快照会被明确拒绝。

## 1. 设计目标

解决测试可重复性和数据管理问题：
- 测试数据快照与版本管理
- 测试环境标识与隔离
- 测试数据准备和清理
- 测试复现能力

## 2. 测试数据快照

### 2.1 数据快照模型

```typescript
interface TestDataSnapshot {
  id: string;
  testCaseId: string;
  taskId: string;
  version: number;
  createdAt: string;
  createdBy: string;
  
  // 数据集
  datasets: Array<{
    table: string;
    format: 'sql' | 'json' | 'csv';
    data: string;  // 可以是SQL INSERT语句、JSON数组或CSV
    rowCount: number;
  }>;
  
  // 外部依赖Mock数据
  mocks: Array<{
    service: string;
    endpoint: string;
    method: string;
    mockResponse: any;
  }>;
  
  // 环境配置
  environmentConfig: {
    [key: string]: string;
  };
  
  // 前置条件
  preconditions: string[];
  
  // 数据依赖
  dependencies: string[];  // 其他快照ID
}
```

### 2.2 创建数据快照

```http
POST /api/v1/test-cases/{testCaseId}/data-snapshots
Content-Type: application/json

{
  "description": "并发核销测试数据",
  "datasets": [
    {
      "table": "coupons",
      "format": "sql",
      "data": "INSERT INTO coupons (id, code, total_count, remaining_count) VALUES ('coupon-001', 'TEST100', 100, 100);",
      "rowCount": 1
    },
    {
      "table": "users",
      "format": "json",
      "data": "[{\"id\": \"user-001\", \"name\": \"测试用户A\"}, {\"id\": \"user-002\", \"name\": \"测试用户B\"}]",
      "rowCount": 2
    }
  ],
  "mocks": [
    {
      "service": "payment-service",
      "endpoint": "/api/payment/deduct",
      "method": "POST",
      "mockResponse": {
        "success": true,
        "transactionId": "mock-tx-001"
      }
    }
  ],
  "preconditions": [
    "数据库已清空",
    "Redis缓存已清空",
    "消息队列已清空"
  ]
}
```

### 2.3 应用数据快照

```http
POST /api/v1/test-environments/{envId}/apply-snapshot
Content-Type: application/json

{
  "snapshotId": "snapshot-001",
  "cleanBeforeApply": true,
  "validateAfterApply": true
}
```

**后端处理**:

```typescript
async function applySnapshot(envId: string, snapshotId: string, options: ApplyOptions) {
  const snapshot = await getSnapshot(snapshotId);
  const env = await getEnvironment(envId);
  
  // 1. 清理现有数据（按测试上下文标记清理，与第 5 节标记隔离策略一致）
  if (options.cleanBeforeApply) {
    for (const dataset of snapshot.datasets) {
      await db.query(`DELETE FROM ${dataset.table} WHERE test_context_id IS NOT NULL`);
    }
  }
  
  // 2. 应用数据
  for (const dataset of snapshot.datasets) {
    if (dataset.format === 'sql') {
      await db.query(dataset.data);
    } else if (dataset.format === 'json') {
      const records = JSON.parse(dataset.data);
      await insertRecords(dataset.table, records);
    }
  }
  
  // 3. Provider 能力必须覆盖快照声明；当前 docker-postgres 对 mocks fail-closed
  if (snapshot.mocks.length > 0) throw new CapabilityNotConfigured('external_service_mocks');
  
  // 4. 验证
  if (options.validateAfterApply) {
    const validation = await validateSnapshot(snapshot, env);
    if (!validation.success) {
      throw new Error(`快照应用失败: ${validation.errors.join(', ')}`);
    }
  }
  
  return { success: true, appliedAt: new Date() };
}
```

## 3. 测试环境管理

### 3.1 环境模型

```typescript
interface TestEnvironment {
  id: string;
  name: string;
  type: 'local' | 'docker' | 'k8s' | 'cloud';
  status: 'available' | 'in_use' | 'recycling' | 'maintenance' | 'error';
  
  // 连接信息
  connection: {
    database: {
      host: string;
      port: number;
      database: string;
      username: string;
      password: string;  // 加密存储
    };
    redis?: {
      host: string;
      port: number;
    };
    apiBaseUrl: string;
  };
  
  // 资源配置
  resources: {
    cpu: string;
    memory: string;
    storage: string;
  };
  
  // 当前使用者
  claimedBy?: string;
  claimedAt?: string;
  leaseExpiresAt?: string;
  
  // 数据状态
  currentSnapshot?: string;
  dataVersion: number;
  
  // 标签
  tags: string[];
  
  createdAt: string;
  updatedAt: string;
}
```

### 3.2 环境生命周期

```mermaid
stateDiagram-v2
    [*] --> available
    available --> in_use: claim
    in_use --> available: release
    in_use --> maintenance: cleanup
    in_use --> error: health_check_failed
    in_use --> recycling: lease_expired (租约过期自动回收)
    recycling --> available: recycled
    recycling --> error: recycle_failed
    maintenance --> available: ready
    available --> error: health_check_failed
    error --> maintenance: repair
```

补充说明：

- `in_use -> error`：环境使用期间健康检查失败，立即下线并通知租约持有者；
- `in_use -> recycling`：租约到期且未续约，系统自动回收（清理数据、重置状态），回收完成后回到 `available`。

### 3.3 环境领取与释放

**领取环境**（领取者身份由 `Authorization: Bearer` 头识别，请求体不携带任何 key）:

```http
POST /api/v1/test-environments/claim
Content-Type: application/json
Authorization: Bearer <API_KEY>

{
  "taskId": "task-001",
  "testCaseId": "tc-001",
  "leaseDuration": 3600,  // 秒
  "requiredSnapshot": "snapshot-001",
  "tags": ["integration", "mysql"]
}
```

**响应**（不包含明文密码，也不返回掩码密码）:

```json
{
  "environmentId": "env-001",
  "connection": {
    "database": {
      "host": "test-db-001.local",
      "port": 5432,
      "database": "test_coupon"
    },
    "apiBaseUrl": "http://test-api-001.local:8080"
  },
  "credentialsEndpoint": "/api/v1/test-environments/env-001/credentials",
  "leaseExpiresAt": "2026-07-03T11:45:00Z",
  "snapshotApplied": true
}
```

**凭证获取设计**：数据库用户名/密码等凭证不随领取响应下发，而是通过 `GET /api/v1/test-environments/{id}/credentials` 一次性获取：

- 仅环境当前租约持有者（按鉴权头识别的 actor）可调用；
- 每个租约周期内只能成功获取一次，再次调用返回 409（错误码 CREDENTIALS_ALREADY_ISSUED，与 OpenAPI 统一错误响应对齐）；
- 凭证在环境释放或租约过期时立即轮换失效；
- 该调用写入审计日志。

**释放环境**:

```http
POST /api/v1/test-environments/{envId}/release
Content-Type: application/json
Authorization: Bearer <API_KEY>

{
  "cleanupData": true,
  "testResult": {
    "testRunId": "run-001",
    "passed": false,
    "preserveDataForDebug": true
  }
}
```

### 3.4 环境池管理

支持动态环境池:

```typescript
interface EnvironmentPool {
  id: string;
  name: string;
  minSize: number;
  maxSize: number;
  currentSize: number;
  availableCount: number;
  
  // 自动扩缩容策略
  autoScale: {
    enabled: boolean;
    scaleUpThreshold: number;   // 使用率阈值
    scaleDownThreshold: number;
    cooldownPeriod: number;     // 冷却时间(秒)
  };
  
  // 环境模板
  template: {
    type: 'docker' | 'k8s';
    image: string;
    resources: {
      cpu: string;
      memory: string;
    };
    initScript?: string;
  };
}
```

## 4. 测试数据生成器

### 4.1 数据生成规则

```typescript
interface DataGenerator {
  table: string;
  count: number;
  rules: Array<{
    column: string;
    type: 'sequence' | 'random' | 'faker' | 'reference' | 'fixed';
    config: any;
  }>;
}
```

**示例**:

```json
{
  "table": "coupons",
  "count": 100,
  "rules": [
    {
      "column": "id",
      "type": "sequence",
      "config": { "prefix": "coupon-", "start": 1, "padding": 6 }
    },
    {
      "column": "code",
      "type": "random",
      "config": { "pattern": "[A-Z]{4}[0-9]{4}", "unique": true }
    },
    {
      "column": "discount_amount",
      "type": "random",
      "config": { "min": 5, "max": 100, "decimals": 2 }
    },
    {
      "column": "user_id",
      "type": "reference",
      "config": { "table": "users", "column": "id", "random": true }
    },
    {
      "column": "status",
      "type": "fixed",
      "config": { "value": "active" }
    },
    {
      "column": "created_at",
      "type": "faker",
      "config": { "method": "date.recent", "args": [30] }
    }
  ]
}
```

### 4.2 批量生成API

```http
POST /api/v1/test-data/generate
Content-Type: application/json

{
  "generators": [
    { "table": "users", "count": 50, "rules": [...] },
    { "table": "coupons", "count": 100, "rules": [...] }
  ],
  "saveAsSnapshot": true,
  "snapshotName": "压力测试数据集"
}
```

## 5. 测试数据隔离

### 5.1 多租户隔离策略

**策略1: 数据库级隔离**

每个测试环境使用独立数据库:

```typescript
const testDb = `test_${taskId}_${timestamp}`;
await createDatabase(testDb);
await applyMigrations(testDb);
await applySnapshot(testDb, snapshotId);
```

**策略2: Schema级隔离**

共享数据库，使用不同Schema:

```sql
CREATE SCHEMA test_task_001;
SET search_path TO test_task_001;
-- 运行测试
DROP SCHEMA test_task_001 CASCADE;
```

**策略3: 标记隔离**

共享表，使用标记字段:

```sql
ALTER TABLE coupons ADD COLUMN test_context_id VARCHAR(100);
CREATE INDEX idx_test_context ON coupons(test_context_id);

-- 测试时只操作带标记的数据
SELECT * FROM coupons WHERE test_context_id = 'test-task-001-run-123';

-- 测试后清理
DELETE FROM coupons WHERE test_context_id = 'test-task-001-run-123';
```

### 5.2 隔离级别选择

```typescript
interface IsolationStrategy {
  level: 'database' | 'schema' | 'table' | 'row';
  cost: 'high' | 'medium' | 'low';
  isolation: 'complete' | 'partial';
  cleanup: 'automatic' | 'manual';
  
  recommendedFor: string[];
}

const strategies: IsolationStrategy[] = [
  {
    level: 'database',
    cost: 'high',
    isolation: 'complete',
    cleanup: 'automatic',
    recommendedFor: ['integration_test', 'e2e_test']
  },
  {
    level: 'row',
    cost: 'low',
    isolation: 'partial',
    cleanup: 'manual',
    recommendedFor: ['unit_test', 'smoke_test']
  }
];
```

## 6. 测试复现包

### 6.1 复现包模型

```typescript
interface ReproductionPackage {
  id: string;
  testRunId: string;
  taskId: string;
  createdAt: string;
  
  // 测试用例
  testCase: {
    id: string;
    code: string;
    version: number;
  };
  
  // 数据快照
  dataSnapshot: {
    id: string;
    downloadUrl: string;
  };
  
  // 环境配置
  environment: {
    type: string;
    version: string;
    config: any;
  };
  
  // 执行参数
  executionParams: {
    concurrency?: number;
    timeout?: number;
    env: Record<string, string>;
  };
  
  // 失败信息
  failure?: {
    errorMessage: string;
    stackTrace: string;
    logs: string;
    screenshots?: string[];
  };
  
  // 复现步骤
  reproductionSteps: string[];
}
```

### 6.2 生成复现包

测试失败时自动生成:

```typescript
async function createReproductionPackage(testRun: TestRun) {
  const pkg: ReproductionPackage = {
    id: generateId(),
    testRunId: testRun.id,
    taskId: testRun.taskId,
    createdAt: new Date().toISOString(),
    
    testCase: {
      id: testRun.testCaseId,
      code: await getTestCaseCode(testRun.testCaseId),
      version: testRun.testCaseVersion
    },
    
    dataSnapshot: {
      id: testRun.dataSnapshotId,
      downloadUrl: await exportSnapshot(testRun.dataSnapshotId)
    },
    
    environment: {
      type: testRun.environment.type,
      version: testRun.environment.version,
      config: await getEnvironmentConfig(testRun.environmentId)
    },
    
    executionParams: testRun.params,
    
    failure: {
      errorMessage: testRun.error,
      stackTrace: testRun.stackTrace,
      logs: await collectLogs(testRun.environmentId, testRun.startedAt, testRun.finishedAt),
      screenshots: await collectScreenshots(testRun.id)
    },
    
    reproductionSteps: generateReproductionSteps(testRun)
  };
  
  await saveReproductionPackage(pkg);
  return pkg;
}
```

### 6.3 使用复现包

当前仅实现复现包的不可变元数据、真实环境供应和快照恢复。任意测试命令必须交给受信 Runner
执行；后端不得直接执行客户端提交的命令。因此 `POST /test-runs/reproduce` 当前固定返回
`501 CAPABILITY_NOT_CONFIGURED(test_reproduction_runner)`，下列流程是未来 Runner Job 契约，
不能作为当前已交付能力。

```http
POST /api/v1/test-runs/reproduce
Content-Type: application/json
Authorization: Bearer <API_KEY>

{
  "reproductionPackageId": "repro-001",
  "environmentId": "env-002"
}
```

**后端处理**:

```typescript
async function reproduce(packageId: string, envId: string) {
  const pkg = await getReproductionPackage(packageId);
  const env = await claimEnvironment(envId);
  
  // 1. 恢复数据
  await applySnapshot(env.id, pkg.dataSnapshot.id);
  
  // 2. 配置环境变量
  await configureEnvironment(env.id, pkg.executionParams.env);
  
  // 3. 运行测试
  const result = await executeTest(
    env.id,
    pkg.testCase.code,
    pkg.executionParams
  );
  
  return {
    reproduced: result.error === pkg.failure.errorMessage,
    newTestRunId: result.id,
    differences: compareResults(pkg.failure, result)
  };
}
```

## 7. 测试数据治理

### 7.1 数据清理策略

```typescript
interface DataRetentionPolicy {
  snapshotRetention: {
    passedTests: number;      // 通过测试的快照保留天数
    failedTests: number;      // 失败测试的快照保留天数
    maxVersions: number;      // 每个测试用例最多保留快照数
  };
  
  environmentRetention: {
    afterRelease: number;     // 环境释放后保留数据天数
    failedTestData: number;   // 失败测试数据保留天数
  };
  
  reproductionPackageRetention: {
    default: number;          // 默认保留天数
    criticalIssues: number;   // 关键问题保留天数
  };
}
```

### 7.2 自动清理任务

```sql
-- 清理过期快照
DELETE FROM test_data_snapshots
WHERE created_at < NOW() - INTERVAL '30 days'
  AND id NOT IN (
    SELECT DISTINCT data_snapshot_id 
    FROM test_runs 
    WHERE status = 'failed'
      AND created_at > NOW() - INTERVAL '90 days'
  );

-- 清理未使用的测试环境数据
DELETE FROM test_environments
WHERE status = 'available'
  AND last_used_at < NOW() - INTERVAL '7 days'
  AND current_snapshot IS NULL;
```

### 7.3 数据审计

记录所有测试数据操作:

```typescript
interface DataAuditLog {
  id: string;
  operation: 'create' | 'apply' | 'export' | 'delete';
  entityType: 'snapshot' | 'environment' | 'reproduction_package';
  entityId: string;
  performedBy: string;
  performedAt: string;
  details: any;
}
```

## 8. 数据库Schema扩展

```sql
-- 测试数据快照表
CREATE TABLE test_data_snapshots (
  id VARCHAR(100) PRIMARY KEY,
  test_case_id VARCHAR(100) REFERENCES test_cases(id),
  task_id VARCHAR(100) REFERENCES tasks(id),
  version INTEGER NOT NULL,
  description TEXT,
  datasets JSONB NOT NULL,
  mocks JSONB,
  environment_config JSONB,
  preconditions TEXT[],
  dependencies VARCHAR(100)[],
  created_by VARCHAR(100) NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  size_bytes BIGINT,
  download_url TEXT
);

-- 测试环境表
CREATE TABLE test_environments (
  id VARCHAR(100) PRIMARY KEY,
  name VARCHAR(200) NOT NULL,
  type VARCHAR(50) NOT NULL,
  status VARCHAR(50) NOT NULL,
  connection JSONB NOT NULL,
  resources JSONB,
  claimed_by VARCHAR(100),
  claimed_at TIMESTAMP,
  lease_expires_at TIMESTAMP,
  current_snapshot VARCHAR(100) REFERENCES test_data_snapshots(id),
  data_version INTEGER DEFAULT 0,
  tags VARCHAR(100)[],
  last_used_at TIMESTAMP,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 环境池表
CREATE TABLE test_environment_pools (
  id VARCHAR(100) PRIMARY KEY,
  name VARCHAR(200) NOT NULL,
  min_size INTEGER NOT NULL,
  max_size INTEGER NOT NULL,
  current_size INTEGER DEFAULT 0,
  available_count INTEGER DEFAULT 0,
  auto_scale JSONB,
  template JSONB NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- 复现包表
CREATE TABLE reproduction_packages (
  id VARCHAR(100) PRIMARY KEY,
  test_run_id VARCHAR(100) REFERENCES test_runs(id),
  task_id VARCHAR(100) REFERENCES tasks(id),
  test_case JSONB NOT NULL,
  data_snapshot JSONB NOT NULL,
  environment JSONB NOT NULL,
  execution_params JSONB,
  failure JSONB,
  reproduction_steps TEXT[],
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  expires_at TIMESTAMP,
  download_count INTEGER DEFAULT 0
);

-- 数据审计日志表
CREATE TABLE test_data_audit_logs (
  id VARCHAR(100) PRIMARY KEY,
  operation VARCHAR(50) NOT NULL,
  entity_type VARCHAR(50) NOT NULL,
  entity_id VARCHAR(100) NOT NULL,
  performed_by VARCHAR(100) NOT NULL,
  performed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  details JSONB
);

-- 索引
CREATE INDEX idx_snapshots_test_case ON test_data_snapshots(test_case_id);
CREATE INDEX idx_snapshots_task ON test_data_snapshots(task_id);
CREATE INDEX idx_environments_status ON test_environments(status);
CREATE INDEX idx_environments_claimed_by ON test_environments(claimed_by);
CREATE INDEX idx_repro_packages_test_run ON reproduction_packages(test_run_id);
CREATE INDEX idx_audit_logs_entity ON test_data_audit_logs(entity_type, entity_id);
```

## 9. Agent集成示例

```python
# 测试Agent工作流 (身份统一由 Authorization: Bearer 头识别, 请求体不携带key)

# 1. 领取环境
env = client.post("/api/v1/test-environments/claim", json={
    "taskId": task_id,
    "testCaseId": test_case_id,
    "requiredSnapshot": snapshot_id
}).json()

# 2. 一次性获取环境凭证 (领取响应不含明文密码)
credentials = client.get(
    f"/api/v1/test-environments/{env['environmentId']}/credentials"
).json()

try:
    # 3. 运行测试
    result = run_test(
        base_url=env["connection"]["apiBaseUrl"],
        db_config={
            **env["connection"]["database"],   # host / port / database
            **credentials["database"]          # username / password (一次性获取)
        }
    )
    
    # 4. 提交测试结果
    test_run = client.post(f"/api/v1/tasks/{task_id}/test-runs", json={
        "testCaseId": test_case_id,
        "environmentId": env["environmentId"],
        "status": "passed" if result.success else "failed",
        "output": result.output,
        "duration": result.duration
    }).json()
    
    # 5. 如果失败,自动生成复现包
    if not result.success:
        repro_pkg = client.get(
            f"/api/v1/test-runs/{test_run['id']}/reproduction-package"
        ).json()
        print(f"复现包已生成: {repro_pkg['id']}")
        
finally:
    # 6. 释放环境
    client.post(f"/api/v1/test-environments/{env['environmentId']}/release", json={
        "cleanupData": True
    })
```
