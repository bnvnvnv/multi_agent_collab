# 状态机设计

版本：v0.4

> 本文件是 canonical 领域状态枚举的唯一真源。主画布另有严格的四态审核生命周期
> `available/pending_review/approved/changes_requested`；执行、失败、blocked 和 stale 只能作为 qualifier，
> 不能扩张这四态。六阶段节点派生只认当前有效阶段批准，canonical 聚合状态本身不得创建下游节点。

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

Requirement canonical 聚合流程（不是主画布节点派生顺序）：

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
| designing | Requirement design/split 当前批准，且拆分产出的任务均 ready | ready_for_dev |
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

Feature 状态只汇总设计产物到后续 Task 覆盖的进度，用于详情与审计；Feature 不是主画布节点，其状态不替代
Requirement design/split 的当前有效批准，也不能直接派生任何主流程节点。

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
 -> Requirement split 当前有效批准（原子释放）
 -> ready
 -> claimed
 -> in_progress
 -> changeset_submitted
 -> ci_running（项目要求 CI 时）
 -> code_reviewing（Task development 阶段待审核）
 -> testing（development 当前批准后）
 -> passed
 -> done
```

### 转移表

| 当前状态 | 触发动作/条件 | 目标状态 |
|---|---|---|
| draft/changes_requested | 所属全部 Requirement split 当前有效批准 | ready |
| changes_requested | 在原 Requirement split 节点整改任务契约 | draft |
| ready | Agent 领取任务（claim，建立租约） | claimed |
| claimed | `POST /tasks/{id}/start` | in_progress |
| in_progress | 提交 ChangeSet（只生成代码/Git/CI 证据，不创建 ReviewRound） | changeset_submitted |
| changeset_submitted | CI 触发 | ci_running |
| changeset_submitted / ci_running | development Evidence Gate 满足并提交 Task development 评审 | code_reviewing |
| ci_running | CI 失败（ChangeSet 置 ci_failed，保留租约） | in_progress |
| code_reviewing | Task development 当前 ReviewRound approved | testing（ChangeSet 投影 approved） |
| code_reviewing | Task development ReviewRound changes_requested/rejected | review_failed（ChangeSet 投影打回） |
| testing | required test 失败 | test_failed |
| test_failed | 修复后提交新 ChangeSet（保留租约，旧 ChangeSet 置 superseded） | in_progress |
| review_failed | 修复后提交新 ChangeSet（保留租约，旧 ChangeSet 置 superseded） | in_progress |
| testing | required tests 全部通过且 Task verification 当前批准 | passed |
| passed | Task acceptance 当前 Revision 由独立 reviewer 批准，服务端原子裁决通过 | done |
| 任意活跃状态* | 被依赖/资源阻塞（持久化 previous_status） | blocked |
| blocked | 阻塞解除 | previous_status |
| 任意活跃状态* | 上下文快照过期（持久化 previous_status） | context_stale |
| context_stale | 重新获取 Context Package 并确认兼容 | previous_status |
| done | reopen 动作（需重新 claim） | ready |

\* 活跃状态指 draft/submitted_for_review/changes_requested/ready/claimed/in_progress/changeset_submitted/ci_running/code_reviewing/testing/test_failed/review_failed。

`submitted_for_review`、`changes_requested` 继续保留在 canonical 枚举中，以读取迁移前数据并完成历史 open
Task ReviewRound；新流程不再创建独立 TaskContract ReviewRound。任务拆分阶段的单一 Revision 固化全部
TaskContract，split 批准事务把关联 `draft/changes_requested` Task 原子释放到 `ready`。

### 顺序阶段与展示状态推导

ChangeSet 只是 development 节点的证据，不创建独立 ReviewRound；代码审核只发生在 Task development
ReviewRound。该阶段当前批准后才首次派生 testing，二者不并行：

1. development 打回 → `review_failed`，原代码编写节点重新开放整改；
2. development 待审核 → `code_reviewing`；
3. development 当前批准、verification 未批准 → `testing`；
4. verification 当前批准 → `passed`；
5. Task acceptance 独立批准事务裁决通过 → `done`。

### 状态机规则

- 孤立状态 `reopened` 已删除：done 通过 reopen 动作直接回到 ready（需重新 claim）；事件名 `task.reopened` 保留；
- blocked 与 context_stale 可从任意活跃状态进入，进入时必须持久化 `previous_status`，解除后恢复到 previous_status；
- test_failed / review_failed 回到 in_progress 时保留原租约，修复后提交新 ChangeSet，旧 ChangeSet 置 superseded。

### 任务完成规则

任务不能直接更新为 done，也不需要 acceptance 之后再调用 `complete_task`。独立 reviewer 批准当前
Task acceptance Revision 时，服务端在同一事务内必须检查：

- 至少一个有效 ChangeSet；
- 任务关联的 required tests 均通过；
- Task development ReviewRound 当前有效批准（其结论已投影到当前 ChangeSet）；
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

主流程（新流程）：

```text
created
 -> submitted
 -> ci_running -> ci_passed（项目要求 CI 时）
 -> approved（Task development 当前批准的投影）
```

### 转移表

| 当前状态 | 触发动作/条件 | 目标状态 |
|---|---|---|
| created | 提交 ChangeSet | submitted |
| submitted | CI 触发 | ci_running |
| ci_running | CI 通过 | ci_passed |
| ci_running | CI 失败 | ci_failed |
| submitted / ci_passed | Task development 当前 ReviewRound approved | approved |
| submitted / ci_passed | Task development ReviewRound changes_requested/rejected | changes_requested |
| ci_failed / changes_requested | 提交新 ChangeSet 替代 | superseded |
| approved | 被更新的 ChangeSet 替代 | superseded |

规则：ChangeSet 不创建独立 ReviewRound 或 review 工作项；新提交的 `review_status=pending` 只表示 Task
development 尚无终态，随后投影该阶段的 approved/changes_requested/rejected。`code_reviewing` 状态及
commented review status 只用于读取历史数据。
失败/打回不回流：ChangeSet 一旦 ci_failed 或 changes_requested，不允许原地修改重跑；必须提交新 ChangeSet，
旧的置 superseded。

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
最终关闭旧 Issue。新一轮仍被打回时不得关闭旧 Issue；Requirement/Task 阶段评审同样必须基于新的不可变
阶段 Revision 重提，不能复活旧批准。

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

### 10.1 主画布六阶段派生状态

以下是 Canvas 投影状态，不替代 Requirement/Feature/Task 的 canonical 状态机。需求分析、需求设计、
任务拆分作用于真实 Requirement；开发、测试、验收逐 Task 作用于真实 Task。只有 Review
`effectiveStatus=approved && isCurrent=true` 才映射产品态 `approved`；无 open 轮次且可领取时为 `available`，
最新轮次 open 时为 `pending_review`，打回/拒绝统一为 `changes_requested`。stale 是 fail-closed 阻塞原因，
已合法派生节点保留并叠加 `blocked/context_stale`，不构成第五种审核结论。每个阶段只读取自身证据、
Review 真值和前序 Gate；下游 done/passed/approved 不得回染上游节点。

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

Canvas 阶段的 `available` 表示“可领取并完成本阶段产出”；它不同于可领取 Task 或 evidence 的 canonical
`ready` 状态。active execution 由 worker busy 动画表达，不改变审核四态。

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
| ChangeSet | submitted / code_reviewing（后者仅历史兼容） | 蓝色 |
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
