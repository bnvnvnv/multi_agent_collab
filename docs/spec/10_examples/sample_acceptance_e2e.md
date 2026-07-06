# 示例端到端验收：优惠券支付

## 1. 准备

- 创建项目：订单系统 Agent 协作 Demo
- 创建仓库：order-service
- 创建 API Key：
  - dev-agent key
  - test-agent key
  - review-agent key

## 2. 流程

### 2.1 创建需求

Agent 调用：

```text
create_requirement
```

结果：

- requirement.status = ready_for_design
- 画布出现需求节点

### 2.2 创建功能点

Agent 调用：

```text
create_feature
```

结果：

- feature 关联 requirement
- feature 绑定 AC-002、AC-003

### 2.3 创建设计和契约

Agent 调用：

```text
create_design_doc
create_contract(api)
create_contract(data)
freeze_contract
```

结果：

- design.status = frozen
- contracts.status = frozen

### 2.4 创建任务

Agent 调用：

```text
create_task
submit_task_for_review
submit_review approved
```

结果：

- task.status = ready

### 2.5 开发

Agent 调用：

```text
claim_task
get_context_package
submit_changeset
```

结果：

- task.status = changeset_submitted
- changeset 有 commit

### 2.6 测试

测试 Agent 调用：

```text
create_test_case
submit_test_run passed
```

结果：

- 测试通过

### 2.7 评审

评审 Agent 调用：

```text
submit_review target=changeset status=approved
```

结果：

- changeset.reviewStatus = approved

### 2.8 完成

Agent 调用：

```text
complete_task
```

结果：

- task.status = done
- 节点绿色
- requirement 状态更新
