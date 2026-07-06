# 服务端状态流转规则

> 版本：v0.2

## 1. 原则

状态必须由服务端根据动作和证据计算。禁止客户端直接设置核心状态为 done、approved、frozen 等终态。所有状态取值使用 canonical 枚举（真源：`02_architecture/04_STATUS_MACHINES.md` v0.2）。

## 2. 需求状态计算

状态计算必须能产出需求 canonical 枚举全集：draft、clarifying、submitted_for_review、changes_requested、ready_for_design、designing、ready_for_dev、developing、verifying、done、problem、blocked、archived。

伪代码：

```text
if requirement archived:                        # 手动归档命令
    requirement.status = archived
else if requirement manually blocked:
    requirement.status = blocked
else if any linked task has status in [test_failed, review_failed, blocked]:
    requirement.status = problem
else if all linked required tasks are done:
    requirement.status = done
else if all linked tasks in [passed] and acceptance pending:
    requirement.status = verifying              # 全部任务通过测试与评审，仅剩验收确认
else if any linked task in [claimed, in_progress, changeset_submitted, ci_running, testing, code_reviewing]:
    requirement.status = developing
else if any linked design in [draft, submitted_for_review, changes_requested]:
    requirement.status = designing
else if has approved/frozen designs and ready tasks:
    requirement.status = ready_for_dev
else if requirement review approved:
    requirement.status = ready_for_design
else if requirement review returned changes_requested:
    requirement.status = changes_requested      # 评审打回，修改后重新 submit-review
else if requirement submitted via POST /requirements/{id}/submit-review:
    requirement.status = submitted_for_review
else if open clarification questions exist:
    requirement.status = clarifying             # 存在未答复的澄清问题
else:
    requirement.status = draft
```

产生条件说明：

- clarifying：需求存在未答复的澄清问题（评审人或澄清 Agent 创建）时进入；答复完毕回到 draft 或直接 submit-review；
- submitted_for_review：显式调用 `POST /requirements/{id}/submit-review`；
- changes_requested：需求评审结论为 changes_requested，修改后可再次 submit-review；
- verifying：所有关联任务均处于 passed（测试与评审全部通过），仅剩验收确认。

## 3. 功能点状态计算

状态计算必须能产出功能点 canonical 枚举全集：draft、ready_for_design、designing、design_reviewing、design_approved、task_splitting、developing、verifying、done、problem、blocked、deprecated。

```text
if feature deprecated:
    feature.status = deprecated
else if feature manually blocked:
    feature.status = blocked
else if any linked task failed or blocked:
    feature.status = problem
else if all linked tasks done:
    feature.status = done
else if all linked tasks in [passed] and acceptance pending:
    feature.status = verifying
else if any linked task in progress:
    feature.status = developing
else if all designs frozen and tasks ready:
    feature.status = task_splitting
else if all designs approved/frozen but tasks not fully created:
    feature.status = design_approved
else if design under review:
    feature.status = design_reviewing
else if design in draft:
    feature.status = designing
else if feature accepted for design:
    feature.status = ready_for_design
else:
    feature.status = draft
```

说明：设计已冻结、任务尚未全部 ready 时定案为 `task_splitting`（v0.1 中 "task_splitting or ready_for_dev" 的二义性在 v0.2 定案为 task_splitting）。

## 4. 设计冻结规则

`POST /design-docs/{id}/approve` 后：

- 如果评审通过，可进入 approved；
- 如果所有必需评审通过，可调用 freeze；
- freeze 时生成 contract version snapshot；
- freeze 后禁止直接更新设计正文和契约核心字段。

## 5. 任务 Ready 检查

任务进入 ready 前必须满足：

- 有 goal；
- 有 boundary.inScope；
- 有 boundary.outOfScope；
- 有至少一个 feature；
- 有 impactAreas；
- 有 completionCriteria；
- 依赖关系合法；
- 必要契约存在；
- 任务评审 approved。

## 6. 任务 Claim 检查

领取任务前必须满足：

- status = ready；
- 没有 active lease；
- depends_on 任务已 done；
- 无 critical/high open Issue；
- 无严重 conflict；
- Agent 有 task:claim scope。

成功后：

- 创建 lease；
- 创建 context snapshot；
- 状态更新为 claimed；
- 写 timeline。

claimed 之后由 Agent 显式调用 `POST /tasks/{id}/start` 触发 claimed→in_progress，开始开发。

## 7. ChangeSet 提交检查

提交 ChangeSet 前必须满足：

- 任务已被当前 Agent 或同账户领取；
- contextSnapshotId 存在；
- repositoryId 合法；
- commit sha 不为空；
- diffSummary 不为空；
- 如果 snapshot stale，则返回错误或标记 stale；
- 如果变更影响范围超出任务声明，则生成 conflict 或要求补充。

成功后：

- 新 ChangeSet 以 created 落库并置为 submitted，同任务旧的未定稿 ChangeSet 置为 superseded；
- 任务状态更新为 changeset_submitted；
- 如果需要 CI，任务进入 ci_running（ChangeSet 进入 ci_running）；
- 写 timeline。

## 8. 测试与评审并行及展示状态推导

ChangeSet 通过 CI 后，代码评审（code_reviewing）与测试（testing）并行进行。任务对外展示状态由服务端按以下优先级推导：

```text
if any required test failed:        display = test_failed
else if review changes_requested/rejected: display = review_failed
else if review not approved yet:    display = code_reviewing
else if required tests not all passed:     display = testing
else:                               display = passed
```

`passed` 之后由 `POST /tasks/{id}/complete` 裁决进入 done。

### 8.1 测试结果规则

提交 TestRun：

- status=passed：记录通过；
- status=failed：生成 Issue，任务展示状态变为 test_failed；
- status=blocked：生成 Issue，任务状态变为 blocked（记录 previous_status）；
- status=skipped：记录但不推动完成。

Required TestCase 必须全部有最新 passed TestRun。

## 9. 评审规则

Review target 为 ChangeSet：

- approved：ChangeSet reviewStatus=approved；
- changes_requested/rejected：生成 Issue，任务展示状态 review_failed；
- commented：不改变状态。

Review target 为 Design/Task：

- approved：允许进入下一阶段；
- changes_requested：目标状态 changes_requested；
- rejected：目标状态 rejected 或 changes_requested。

禁止评审自己提交的对象（SELF_REVIEW_FORBIDDEN）。

## 9.1 失败恢复与异常状态规则

- test_failed / review_failed → in_progress：Agent 修复问题后回到 in_progress 继续开发，保留原租约（不需重新 claim）；提交新 ChangeSet 时旧 ChangeSet 置为 superseded；
- blocked / context_stale：进入时服务端把当前状态存入 `previous_status`；阻塞解除或上下文刷新确认后，恢复为 `previous_status` 并清空该字段；
- done →（reopen）→ ready：`POST /tasks/{id}/reopen` 将已完成任务重新打开为 ready，原租约与 assignee 清空，必须重新 claim 才能继续开发。

## 10. 任务 Complete 检查

完成任务必须满足（complete 裁决条件）：

```text
has valid changeset
latest changeset reviewStatus == approved
all required test cases have passed latest test run on latest changeset
all critical/high issues linked to task are closed
no active blocker
no stale context unresolved
all depends_on tasks done
```

否则返回：

```json
{
  "code": "COMPLETION_CHECK_FAILED",
  "details": {
    "missing": ["code_review_approved", "required_tests_passed"]
  }
}
```

## 11. Issue 状态规则

Issue 主链路：open → fixing → resolved → verified → closed。

- failed test 自动创建 issue（open）；
- review changes_requested 自动创建 issue（open）；
- 认领修复后进入 fixing；
- `POST /issues/{id}/resolve`（带 resolution）后进入 resolved；
- resolved 后必须验证：`POST /issues/{id}/verify`，body 带 passed；
  - passed=true：进入 verified；
  - passed=false：服务端置回 open，重新走修复链路；
- verified 后可调用 `POST /issues/{id}/close` 关闭；
- open 状态可裁决为 wont_fix / duplicate / invalid；
- critical/high issue 未关闭时任务不能 done。

## 12. Change Request 规则

冻结对象修改必须走 Change Request：

1. create；
2. analyze；
3. accept/reject；
4. implement；
5. close。

接受 Change Request 后：

- 相关 contract/design 标记 change_pending；
- 相关任务 context snapshot 标记 stale（任务进入 context_stale，存 previous_status）；
- 受影响任务进入需确认状态或 problem 状态。

## 13. 状态变更副作用

每次状态变更必须：

- 更新目标状态；
- 写 TimelineEvent；
- 更新 CanvasNode visual_status；
- 发布事件；
- 重新计算上游对象状态。

## 14. 状态转移总表（状态 × 触发命令 × 前置条件 × 目标状态）

本表与 `02_architecture/04_STATUS_MACHINES.md` v0.2 一致，并以该文档为真源；不一致时以状态机文档为准。

### 14.1 需求（Requirement）

| 当前状态 | 触发命令/事件 | 前置条件 | 目标状态 |
|---|---|---|---|
| draft | 澄清问题被创建 | 存在未答复澄清问题 | clarifying |
| clarifying | 澄清问题全部答复 | 无未答复问题 | draft |
| draft/clarifying | POST /requirements/{id}/submit-review | 有验收标准 | submitted_for_review |
| submitted_for_review | POST /requirements/{id}/approve | 评审通过 | ready_for_design |
| submitted_for_review | POST /reviews（changes_requested） | — | changes_requested |
| changes_requested | POST /requirements/{id}/submit-review | 已按意见修改 | submitted_for_review |
| ready_for_design | 服务端计算（设计创建/评审中） | 关联设计在 draft/评审中 | designing |
| designing | 服务端计算 | 设计 approved/frozen 且任务 ready | ready_for_dev |
| ready_for_dev | 服务端计算 | 任一任务进入开发链路 | developing |
| developing | 服务端计算 | 全部任务 passed，待验收 | verifying |
| verifying | 服务端计算 | 全部必需任务 done | done |
| 任意非终态 | 服务端计算 | 任一任务 test_failed/review_failed/blocked | problem |
| problem | 服务端计算 | 失败/阻塞消除 | 恢复计算所得状态 |
| 任意 | 手动阻塞 | — | blocked |
| done/任意 | 归档命令 | — | archived |

### 14.2 功能点（Feature）

| 当前状态 | 触发命令/事件 | 前置条件 | 目标状态 |
|---|---|---|---|
| draft | 服务端计算（需求 ready_for_design） | 绑定需求 | ready_for_design |
| ready_for_design | 设计创建 | — | designing |
| designing | 设计 submit-review | — | design_reviewing |
| design_reviewing | 设计 approve | 评审通过 | design_approved |
| design_approved | 服务端计算 | 设计冻结、任务未全部 ready | task_splitting |
| task_splitting | 服务端计算 | 任一任务进入开发链路 | developing |
| developing | 服务端计算 | 全部任务 passed | verifying |
| verifying | 服务端计算 | 全部任务 done | done |
| 任意非终态 | 服务端计算 | 任一任务失败/阻塞 | problem / blocked |
| 任意 | 废弃命令 | — | deprecated |

### 14.3 设计文档（DesignDoc）

| 当前状态 | 触发命令/事件 | 前置条件 | 目标状态 |
|---|---|---|---|
| draft | POST /design-docs/{id}/submit-review | — | submitted_for_review |
| submitted_for_review | POST /design-docs/{id}/approve | 必需评审全部通过 | approved |
| submitted_for_review | POST /reviews（changes_requested） | — | changes_requested |
| changes_requested | POST /design-docs/{id}/submit-review | 已修改 | submitted_for_review |
| approved | freeze 命令 | 契约快照可生成 | frozen |
| frozen | Change Request 被接受 | — | change_pending |
| change_pending | Change Request 实施完成并重新评审通过 | — | approved → frozen |
| frozen | 废弃命令 | — | deprecated |

### 14.4 契约（Contract）

| 当前状态 | 触发命令/事件 | 前置条件 | 目标状态 |
|---|---|---|---|
| draft | 提交评审 | — | reviewing |
| reviewing | 评审通过 | — | approved |
| reviewing | 评审打回 | — | changes_requested |
| changes_requested | 修改后重新提交 | — | reviewing |
| approved | POST /contracts/{id}/freeze | — | frozen |
| frozen | Change Request 被接受 | — | change_pending |
| change_pending | 变更实施并重新评审通过 | — | approved → frozen |
| frozen | 废弃命令 | — | deprecated |

### 14.5 任务（Task）

| 当前状态 | 触发命令/事件 | 前置条件 | 目标状态 |
|---|---|---|---|
| draft | POST /tasks/{id}/submit-review | 有 goal/boundary/impactAreas/completionCriteria | submitted_for_review |
| submitted_for_review | POST /tasks/{id}/approve | 任务评审通过 | ready |
| submitted_for_review | POST /reviews（changes_requested） | — | changes_requested |
| changes_requested | POST /tasks/{id}/submit-review | 已修改 | submitted_for_review |
| ready | POST /tasks/{id}/claim | 无有效租约、依赖 done、无 critical/high open Issue | claimed |
| claimed | POST /tasks/{id}/start | 租约有效 | in_progress |
| claimed/in_progress | POST /tasks/{id}/release | 持有租约 | ready |
| in_progress | POST /tasks/{id}/changesets | contextSnapshot 有效 | changeset_submitted |
| changeset_submitted | CI 触发 | 需要 CI | ci_running |
| ci_running | CI 通过 | — | code_reviewing‖testing（并行，展示状态推导） |
| ci_running | CI 失败 | — | in_progress（ChangeSet=ci_failed，生成 Issue） |
| code_reviewing/testing | required test failed | — | test_failed |
| code_reviewing/testing | review changes_requested/rejected | — | review_failed |
| test_failed/review_failed | 修复后继续开发 | 保留租约 | in_progress（新 ChangeSet 置旧 superseded） |
| code_reviewing/testing | 评审 approved 且 required tests 全 passed | — | passed |
| passed | POST /tasks/{id}/complete | TestRun 全 passed + Review approved + critical/high Issue 全 closed | done |
| done | POST /tasks/{id}/reopen | — | ready（需重新 claim） |
| 任意活动态 | 阻塞事件 | 存 previous_status | blocked |
| 任意活动态 | 上下文过期 | 存 previous_status | context_stale |
| blocked/context_stale | 阻塞解除/上下文刷新确认 | — | 恢复 previous_status |

### 14.6 ChangeSet

| 当前状态 | 触发命令/事件 | 前置条件 | 目标状态 |
|---|---|---|---|
| created | 提交完成 | 校验通过 | submitted |
| submitted | CI 触发 | — | ci_running |
| ci_running | CI 通过/失败 | — | ci_passed / ci_failed |
| ci_passed | 评审开始 | — | code_reviewing |
| code_reviewing | 评审 approved | — | approved |
| code_reviewing | 评审 changes_requested | — | changes_requested |
| 任意非 approved | 同任务新 ChangeSet 提交 | — | superseded |

### 14.7 Issue

| 当前状态 | 触发命令/事件 | 前置条件 | 目标状态 |
|---|---|---|---|
| open | 认领修复 | — | fixing |
| fixing | POST /issues/{id}/resolve | 带 resolution | resolved |
| resolved | POST /issues/{id}/verify（passed=true） | — | verified |
| resolved | POST /issues/{id}/verify（passed=false） | — | open（服务端置回） |
| verified | POST /issues/{id}/close | — | closed |
| open | 裁决命令 | — | wont_fix / duplicate / invalid |

### 14.8 变更请求（ChangeRequest）

| 当前状态 | 触发命令/事件 | 前置条件 | 目标状态 |
|---|---|---|---|
| created | POST /change-requests/{id}/analyze | — | analyzing |
| analyzing | POST /change-requests/{id}/accept | 影响分析完成 | accepted |
| analyzing/created | POST /change-requests/{id}/reject | — | rejected |
| accepted | POST /change-requests/{id}/implement | — | implementing → implemented |
| implemented | POST /change-requests/{id}/close | 相关对象已更新 | closed |
