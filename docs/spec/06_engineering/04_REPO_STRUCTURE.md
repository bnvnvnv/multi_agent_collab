# 推荐仓库结构

## 1. 单仓库结构

```text
multi-agent-collab-system/
  AGENTS.md
  README.md
  docs/
  backend/
    src/
      modules/
        auth/
        project/
        requirement/
        feature/
        design/
        contract/
        task/
        changeset/
        test/
        review/
        issue/
        timeline/
        canvas/
        agent-context/
        workflow/
      common/
      database/
      main.ts
    test/
    migrations/
    package.json
  frontend/
    src/
      pages/
      components/
      api/
      state/
      types/
    package.json
  skill/
    README.md
    python/
    node/
  e2e/
    api/
    playwright/
  docker-compose.yml
  openapi.yaml
```

## 2. docs 放置

将本文档包放入：

```text
docs/spec/
```

根目录保留：

```text
AGENTS.md
```

方便本地 Agent 首先读取。

## 3. 后端模块目录示例

```text
backend/src/modules/task/
  task.controller.ts
  task.service.ts
  task.workflow.ts
  task.repository.ts
  task.types.ts
  task.errors.ts
  task.spec.ts
```

## 4. 前端目录示例

```text
frontend/src/components/Canvas/
  CanvasWorkspace.tsx
  NodeCard.tsx
  EdgeRenderer.tsx
  useCanvasData.ts
```

## 5. 测试目录

```text
e2e/
  api/
    requirement.spec.ts
    task-workflow.spec.ts
    test-run.spec.ts
  scenarios/
    coupon-payment.e2e.ts
```

## 6. 配置

```text
.env.example
docker-compose.yml
backend/.env.example
frontend/.env.example
skill/config.example.json
```
