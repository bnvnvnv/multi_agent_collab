# 状态机设计

版本：v0.3

> 本文件是全系统状态枚举的唯一真源。其他文档（产品需求、领域模型、API、前端视觉规范等）引用状态时，必须与本文件保持一致。

## 1. 需求状态机

状态枚举：

```text
draft
clarifying
submitted_for_review
changes_requested
ready_for_design
designing
ready_for_dev
developing
verifying
done
problem
blocked
archived
```

主流程：

```text
draft
 -> submitted_for_review
 -> ready_for_design
 -> designing
 -> ready_for_dev
 -> developing
 -> verifying
 -> done
```

评审与打回回流：

```text
draft -> submitted_for_review -> (approved) -> ready_for_design
submitted_for_review -> changes_requested -> draft
```

### 状态说明

| 状态 | 说明 |
|---|---|
| draft | 草稿 |
| clarifying | 澄清中 |
| submitted_for_review | 已提交需求评审 |
| changes_requested | 评审打回，等待修改 |
| ready_for_design | 可设计 |
| designing | 设计中 |
| ready_for_dev | 可开发 |
| developing | 开发中 |
| verifying | 验证中 |
| done | 完成 |
| problem | 存在失败任务或关键 Issue |
| blocked | 被外部依赖阻塞 |
| archived | 归档 |

### 转移表

| 当前状态 | 触发动作/条件 | 目标状态 |
|---|---|---|
| draft | 发起需求澄清 | clarifying |
| clarifying | 澄清完成，回写需求内容 | draft |
| draft | 提交需求评审 | submitted_for_review |
| submitted_for_review | 评审通过（approved） | ready_for_design |
| submitted_for_review | 评审打回（changes_requested） | changes_requested |
| changes_requested | 提出人根据评审意见修改需求 | draft |
| ready_for_design | 设计 Agent 开始设计 | designing |
| designing | 全部功能点设计通过并冻结 | ready_for_dev |
| ready_for_dev | 任一关联任务开始开发 | developing |
| developing | 全部任务进入验证阶段 | verifying |
| verifying | 全部功能点 done | done |
| 任意活跃状态* | 出现失败任务 / open 的关键 Issue（持久化 previous_status） | problem |
| problem | 问题修复完成 | previous_status（回到进入 problem 前的阶段状态） |
| 任意活跃状态* | 被外部依赖阻塞（持久化 previous_status） | blocked |
| blocked | 阻塞解除 | previous_status |
| done | 显式 archive 动作 | archived |
| draft | 显式 archive 动作 | archived |

\* 活跃状态指 draft/clarifying/submitted_for_review/changes_requested/ready_for_design/designing/ready_for_dev/developing/verifying。

规则：

- 进入 problem / blocked 时必须持久化 `previous_status`，修复或解除后恢复到进入前的阶段状态；
- archived 只能由显式 archive 动作触发，且只能从 done 或 draft 进入。

## 2. 功能点状态机

状态枚举：

```text
draft
ready_for_design
designing
design_reviewing
design_approved
task_splitting
developing
verifying
done
problem
blocked
deprecated
```

主流程：

```text
draft
 -> ready_for_design
 -> designing
 -> design_reviewing
 -> design_approved
 -> task_splitting
 -> developing
 -> verifying
 -> done
```

### 转移表

| 当前状态 | 触发动作/条件 | 目标状态 |
|---|---|---|
| draft | 功能点确认，所属需求进入 ready_for_design | ready_for_design |
| ready_for_design | 设计 Agent 开始设计 | designing |
| designing | 设计文档提交评审 | design_reviewing |
| design_reviewing | 设计评审通过 | design_approved |
| design_reviewing | 设计评审打回 | designing |
| design_approved | 开始任务拆分 | task_splitting |
| task_splitting | 任务契约创建完成并开始开发 | developing |
| developing | 全部关联任务 passed/done | verifying |
| verifying | 验收通过 | done |
| 任意活跃状态* | 出现失败任务 / 关键 Issue（持久化 previous_status） | problem |
| problem | 问题修复完成 | previous_status |
| 任意活跃状态* | 被外部依赖阻塞（持久化 previous_status） | blocked |
| blocked | 阻塞解除 | previous_status |
| 任意状态 | 需求变更导致功能点作废，或人工显式废弃 | deprecated |

\* 活跃状态指 draft/ready_for_design/designing/design_reviewing/design_approved/task_splitting/developing/verifying。

规则：

- verifying 的进入条件是全部关联任务处于 passed 或 done；
- deprecated 由需求变更（Change Request 接受后判定功能点作废）或人工显式废弃触发。

## 3. 设计状态机

状态枚举：

```text
draft
submitted_for_review
changes_requested
approved
frozen
change_pending
deprecated
```

主流程：

```text
draft
 -> submitted_for_review
 -> approved
 -> frozen
```

打回：

```text
submitted_for_review -> changes_requested -> draft
```

变更（必须重新评审，禁止绕过评审直接改回 approved）：

```text
frozen -> change_pending -> submitted_for_review -> approved -> frozen
```

废弃：

```text
frozen -> deprecated
```

### 转移表

| 当前状态 | 触发动作/条件 | 目标状态 |
|---|---|---|
| draft | 提交设计评审 | submitted_for_review |
| submitted_for_review | 评审通过 | approved |
| submitted_for_review | 评审打回 | changes_requested |
| changes_requested | 作者根据评审意见修改 | draft |
| approved | 冻结设计 | frozen |
| frozen | Change Request 接受，进入变更流程（持久化变更原因） | change_pending |
| change_pending | 变更内容完成，重新提交评审 | submitted_for_review |
| frozen | 显式废弃 | deprecated |

规则：

- 打回状态统一命名为 `changes_requested`，变更中状态统一命名为 `change_pending`，两者语义不同，禁止混用；
- 冻结后的设计变更必须走 change_pending → submitted_for_review 重新评审，不允许从 change_pending 直接进入 approved。

## 4. Contract 状态机

状态枚举：

```text
draft
reviewing
changes_requested
approved
frozen
change_pending
deprecated
```

主流程：

```text
draft
 -> reviewing
 -> approved
 -> frozen
```

打回：

```text
reviewing -> changes_requested -> draft
```

冻结后禁止直接修改。如果必须修改（重新评审）：

```text
frozen -> change_pending -> reviewing -> approved -> frozen
```

废弃：

```text
frozen -> deprecated
```

### 转移表

| 当前状态 | 触发动作/条件 | 目标状态 |
|---|---|---|
| draft | 提交契约评审 | reviewing |
| reviewing | 评审通过 | approved |
| reviewing | 评审打回 | changes_requested |
| changes_requested | 作者根据评审意见修改 | draft |
| approved | 冻结契约 | frozen |
| frozen | Change Request 接受，进入变更流程 | change_pending |
| change_pending | 变更内容完成，重新提交评审 | reviewing |
| frozen | 显式废弃（与领域模型对齐） | deprecated |

## 5. 任务状态机

状态枚举：

```text
draft
submitted_for_review
changes_requested
ready
claimed
in_progress
changeset_submitted
ci_running
code_reviewing
testing
test_failed
review_failed
passed
done
blocked
context_stale
```

主流程：

```text
draft
 -> submitted_for_review
 -> ready
 -> claimed
 -> in_progress
 -> changeset_submitted
 -> ci_running
 -> code_reviewing / testing（并行）
 -> passed
 -> done
```

### 转移表

| 当前状态 | 触发动作/条件 | 目标状态 |
|---|---|---|
| draft | 提交任务契约评审 | submitted_for_review |
| submitted_for_review | 评审通过 | ready |
| submitted_for_review | 评审打回 | changes_requested |
| changes_requested | 修改任务契约 | draft |
| ready | Agent 领取任务（claim，建立租约） | claimed |
| claimed | `POST /tasks/{id}/start` | in_progress |
| in_progress | 提交 ChangeSet | changeset_submitted |
| changeset_submitted | CI 触发 | ci_running |
| ci_running | CI 通过，代码评审与测试并行开始 | code_reviewing / testing（推导展示，见下） |
| ci_running | CI 失败（ChangeSet 置 ci_failed，保留租约） | in_progress |
| testing | required test 失败 | test_failed |
| code_reviewing | 代码评审打回 | review_failed |
| test_failed | 修复后提交新 ChangeSet（保留租约，旧 ChangeSet 置 superseded） | in_progress |
| review_failed | 修复后提交新 ChangeSet（保留租约，旧 ChangeSet 置 superseded） | in_progress |
| code_reviewing / testing | 评审 approved 且全部 required tests 通过 | passed |
| passed | `complete` 命令，服务端裁决通过 | done |
| 任意活跃状态* | 被依赖/资源阻塞（持久化 previous_status） | blocked |
| blocked | 阻塞解除 | previous_status |
| 任意活跃状态* | 上下文快照过期（持久化 previous_status） | context_stale |
| context_stale | 重新获取 Context Package 并确认兼容 | previous_status |
| done | reopen 动作（需重新 claim） | ready |

\* 活跃状态指 draft/submitted_for_review/changes_requested/ready/claimed/in_progress/changeset_submitted/ci_running/code_reviewing/testing/test_failed/review_failed。

### 并行评审与测试的展示状态推导

code_reviewing 与 testing 可以并行进行。服务端按以下优先级推导任务展示状态：

1. 任一失败 → 对应的 test_failed / review_failed；
2. 否则评审未完成 → code_reviewing；
3. 否则测试未完成 → testing；
4. 全部通过 → passed；
5. `complete` 命令裁决通过 → done。

### 状态机规则

- 孤立状态 `reopened` 已删除：done 通过 reopen 动作直接回到 ready（需重新 claim）；事件名 `task.reopened` 保留；
- blocked 与 context_stale 可从任意活跃状态进入，进入时必须持久化 `previous_status`，解除后恢复到 previous_status；
- test_failed / review_failed 回到 in_progress 时保留原租约，修复后提交新 ChangeSet，旧 ChangeSet 置 superseded。

### 任务完成规则

任务不能直接更新为 done。服务端必须检查：

- 至少一个有效 ChangeSet；
- 任务关联的 required tests 均通过；
- 最新代码评审 approved；
- 无 open 的 critical/high Issue；
- 无未解决 blocker；
- 基于的 Context Snapshot 未过期，或已确认兼容；
- 必要文档和契约已更新。

## 6. ChangeSet 状态机

状态枚举：

```text
created
submitted
ci_running
ci_failed
ci_passed
code_reviewing
changes_requested
approved
superseded
```

主流程：

```text
created
 -> submitted
 -> ci_running
 -> ci_passed
 -> code_reviewing
 -> approved
```

### 转移表

| 当前状态 | 触发动作/条件 | 目标状态 |
|---|---|---|
| created | 提交 ChangeSet | submitted |
| submitted | CI 触发 | ci_running |
| ci_running | CI 通过 | ci_passed |
| ci_running | CI 失败 | ci_failed |
| ci_passed | 进入代码评审 | code_reviewing |
| code_reviewing | 评审通过 | approved |
| code_reviewing | 评审打回 | changes_requested |
| ci_failed / changes_requested | 提交新 ChangeSet 替代 | superseded |
| approved | 被更新的 ChangeSet 替代 | superseded |

规则：失败/打回不回流。ChangeSet 一旦 ci_failed 或 changes_requested，不允许原地修改重跑；必须提交新 ChangeSet，旧的置 superseded。

## 7. TestRun 状态

```text
passed
failed
blocked
skipped
```

如果 required test failed，则任务进入 `test_failed`。

## 8. Review 状态

```text
commented
approved
changes_requested
rejected
```

## 9. Issue 状态机

状态枚举：

```text
open
fixing
resolved
verified
closed
wont_fix
duplicate
invalid
```

主流程：

```text
open
 -> fixing
 -> resolved
 -> verified
 -> closed
```

### 转移表

| 当前状态 | 触发动作/条件 | 目标状态 |
|---|---|---|
| open | 负责人开始修复 | fixing |
| open / fixing | 修复声明绑定已验证 ChangeSet 或可信证据 | resolved |
| resolved | 独立复验通过，且绑定当前修复后的可信执行证据 | verified |
| resolved | 独立复验不通过，且绑定当前修复后的可信执行证据 | open |
| verified | 当前修复存在 trusted passed verification | closed |
| open / fixing | 治理角色以非空理由接受不修复风险 | wont_fix |
| open / fixing | 治理角色以非空理由确认重复并接受风险 | duplicate |
| open / fixing | 治理角色以非空理由确认无效并接受风险 | invalid |

普通 Requirement、DesignDoc、Contract、Task 的 Review Issue 使用同一主链路，但由后续更高版本的
不可变 Revision 和独立 approved Review 在一个事务内生成 Resolution、Verification 与三个状态事件，
最终关闭旧 Issue。新一轮仍被打回时不得关闭旧 Issue；Feature 阶段聚合评审仍使用阶段快照整改协议。

## 10. ChangeRequest 状态机

```text
created
 -> analyzing
 -> accepted
 -> implementing
 -> implemented
 -> closed
```

可选：

```text
created -> rejected
```

### 10.1 主画布 Feature Stage 派生状态

以下是 Canvas 投影状态，不替代 Feature/Task 的 canonical 状态机。对可见的功能点、编码、测试、验收
节点，只有 Review `effectiveStatus=approved && isCurrent=true` 才派生 `done`；Evidence Gate 已齐全但
尚未当前批准时为 `ready`，最新轮次 open 时为 `reviewing`，stale 时为 `context_stale`，打回/拒绝保持
`changes_requested`/`rejected`。每个阶段只读取自身证据和 Review 真值，下游 done/passed/approved 不得
回染上游节点。

## 11. 状态颜色映射

### 类别映射

| 状态类别 | 颜色 |
|---|---|
| draft / Task ready / 终止类（archived、deprecated、superseded 等） | 灰色 |
| reviewing / pending / 等待类 | 蓝色 |
| in_progress / testing / 执行类 | 黄色 |
| passed / approved / done | 绿色 |
| changes_requested / test_failed / review_failed / problem / open（Issue）/ failed 类 | 红色 |
| context_stale / blocked / conflict / risk / change_pending | 橙色 |
| cross_requirement / shared | 紫色 |

Canvas Feature Stage 的 `ready` 表示“证据齐全、等待当前评审”，产品投影使用黄色待处理语义；它不同于
可领取 Task 的 canonical `ready` 灰色状态。

### 逐状态映射

每个状态机的每个状态都必须有颜色映射，不得有状态无颜色。

| 对象 | 状态 | 颜色 |
|---|---|---|
| Requirement | draft / ready_for_design / ready_for_dev / archived | 灰色 |
| Requirement | clarifying / submitted_for_review | 蓝色 |
| Requirement | designing / developing / verifying | 黄色 |
| Requirement | done | 绿色 |
| Requirement | changes_requested / problem | 红色 |
| Requirement | blocked | 橙色 |
| Feature | draft / ready_for_design / deprecated | 灰色 |
| Feature | design_reviewing | 蓝色 |
| Feature | designing / task_splitting / developing / verifying | 黄色 |
| Feature | design_approved / done | 绿色 |
| Feature | problem | 红色 |
| Feature | blocked | 橙色 |
| DesignDoc | draft / deprecated | 灰色 |
| DesignDoc | submitted_for_review | 蓝色 |
| DesignDoc | approved / frozen | 绿色 |
| DesignDoc | changes_requested | 红色 |
| DesignDoc | change_pending | 橙色 |
| Contract | draft / deprecated | 灰色 |
| Contract | reviewing | 蓝色 |
| Contract | approved / frozen | 绿色 |
| Contract | changes_requested | 红色 |
| Contract | change_pending | 橙色 |
| Task | draft / ready | 灰色 |
| Task | submitted_for_review / claimed / changeset_submitted / code_reviewing | 蓝色 |
| Task | in_progress / ci_running / testing | 黄色 |
| Task | passed / done | 绿色 |
| Task | changes_requested / test_failed / review_failed | 红色 |
| Task | blocked / context_stale | 橙色 |
| ChangeSet | created / superseded | 灰色 |
| ChangeSet | submitted / code_reviewing | 蓝色 |
| ChangeSet | ci_running | 黄色 |
| ChangeSet | ci_passed / approved | 绿色 |
| ChangeSet | ci_failed / changes_requested | 红色 |
| TestRun | skipped | 灰色 |
| TestRun | passed | 绿色 |
| TestRun | failed | 红色 |
| TestRun | blocked | 橙色 |
| Review | commented | 蓝色 |
| Review | approved | 绿色 |
| Review | changes_requested / rejected | 红色 |
| Issue | wont_fix / duplicate / invalid | 灰色 |
| Issue | resolved | 蓝色 |
| Issue | fixing | 黄色 |
| Issue | verified / closed | 绿色 |
| Issue | open | 红色 |
| ChangeRequest | created / rejected | 灰色 |
| ChangeRequest | analyzing | 蓝色 |
| ChangeRequest | implementing | 黄色 |
| ChangeRequest | accepted / implemented / closed | 绿色 |

## 12. 状态事件

每次状态变化必须写入 TimelineEvent：

```json
{
  "eventType": "status.changed",
  "targetType": "task",
  "targetId": "task_001",
  "fromStatus": "testing",
  "toStatus": "test_failed",
  "reason": "Required test case failed"
}
```
