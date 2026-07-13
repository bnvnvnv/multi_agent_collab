# 服务端状态流转规则

> 版本：v0.4

## 1. 原则

状态必须由服务端根据动作和证据计算。禁止客户端直接设置核心状态为 done、approved、frozen 等终态。
所有 canonical 状态取值使用 `02_architecture/04_STATUS_MACHINES.md` v0.4；主画布下游节点只由前序阶段
`effectiveStatus=approved && isCurrent=true` 首次派生，Requirement/Feature/Task 聚合状态、历史事实和
active assignment 均不得绕过该 Gate。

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
else if requirement analysis submitted via POST /requirements/{id}/stages/analysis/submit-review:
    requirement.status = submitted_for_review
else if open clarification questions exist:
    requirement.status = clarifying             # 存在未答复的澄清问题
else:
    requirement.status = draft
```

产生条件说明：

- clarifying：需求存在未答复的澄清问题（评审人或澄清 Agent 创建）时进入；答复完毕回到 draft 或直接 submit-review；
- submitted_for_review：领取需求分析工作后显式调用 `POST /requirements/{id}/stages/analysis/submit-review`；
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

### 3.1 主画布阶段投影状态

Canonical Requirement/Feature/Task 状态与主画布阶段状态是不同口径。主画布固定使用 Requirement 的
`analysis/design/split` 和逐 Task 的 `development/verification/acceptance`，服务端按本阶段 Evidence Gate、
Review Summary 与前序 Gate 计算：

```text
if predecessor was never approved:
    canvas stage is not materialized
else if review.effectiveStatus == approved and review.isCurrent == true:
    canvas review status = approved
else if review.effectiveStatus == stale:
    retain materialized node; canvas blocker = context_stale
else if review.effectiveStatus in [changes_requested, rejected]:
    canvas review status = changes_requested
else if review.latestStatus == open:
    canvas review status = pending_review
else:
    canvas review status = available
```

- `latestStatus=approved` 只是历史记录，不能替代 `effectiveStatus=approved && isCurrent=true`；
- `available` 表示画布阶段可领取，不是完成态，不能使用 green/celebrate；Task/evidence 的 canonical `ready`
  只用于内部工作流，active assignment 另由 worker busy 表达；
- `context_stale`、`changes_requested` 和 `rejected` 均 fail closed，并在原节点展示失效或打回原因；
- 某阶段不得读取后续阶段或上层 canonical 状态来推导自身完成。Task done、测试 passed、acceptance
  approved 等下游事实不能把尚无当前有效批准的 analysis/design/split/development/verification 节点回染为完成；
- `aggregatedStatus` 必须由上述阶段状态映射，不能再叠加下游 Task/ChangeSet 的历史绿色状态覆盖 Review 真值。

## 4. Revision、Review Round 与冻结规则

- Requirement、DesignDoc、Contract 及 Requirement/Task 阶段的 `submit-review` 为当前不可变 Revision 创建唯一 open Review Round，并在响应中返回 `reviewRound`；
- 评审结论统一通过 `POST /reviews` 提交，`reviewRoundId` 是权威目标；四类 direct approve 命令不存在；
- `commented` 只追加意见，Review Round 保持 open；approved / changes_requested / rejected 关闭轮次并推进状态；
- DesignDoc 评审 approved 后可调用 `POST /design-docs/{id}/freeze`；freeze 沿用已评审 Revision，不新增 Revision；
- DesignDoc approved/frozen 不会级联批准 Contract。每个 Contract 必须独立 submit-review、独立 Review Round approved，再调用 freeze；
- Contract freeze 不增加 Contract version，而是把当前已评审 Revision 固化为新的 active Baseline，旧 active Baseline 变为 superseded；
- DesignDoc 或 Contract 冻结后禁止直接修改核心内容，必须走 Change Request。

## 5. 任务 Ready 检查

TaskContract 完整性在 Requirement split Revision 的证据门禁中统一检查。任务进入 ready 前必须满足：

- 有 goal；
- 有 boundary.inScope；
- 有 boundary.outOfScope；
- 有至少一个 feature；
- 有 impactAreas；
- 有至少一个非 `read` 的有效 `path` ImpactArea；仅含 API/class/table 等语义范围的 draft
  必须先通过带版本号的 PATCH 补充 path 范围；
- 有 completionCriteria；
- 依赖关系合法；
- 所有任务 Contract 链接绑定当前 frozen Contract 的 active Baseline；
- 当前任务不可变 Revision 存在；
- 所属全部 Requirement 的 split Review 当前有效批准。

split 提交时在不可变快照中检查上述 TaskContract 事实；批准事务锁定关联 Task，并仅在全部父 Requirement
split 当前有效时把 `draft/changes_requested` 原子更新为 `ready`。不存在逐 Task 契约批准门槛。

## 6. 任务 Claim 检查

领取任务前必须满足：

- status = ready；
- 没有 active lease；
- depends_on 任务已 done；
- 无 critical open Issue；
- 无严重 conflict；
- Contract Baseline 仍为对应 frozen Contract 的 active Baseline；
- Agent 有 task:claim scope。

`GET /tasks/{id}/gates` 的 `claim` 裁决与 claim 命令使用同一检查实现。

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
- changedAreas 必须非空；可信 Git diff 的每个 changedFile 必须同时落在 Task 的非 read path
  范围和 ChangeSet 声明的 path 范围内，`overrideOutOfScope` 不放行真实文件越界。

成功后：

- 新 ChangeSet 以 created 落库并置为 submitted，同任务旧的未定稿 ChangeSet 置为 superseded；
- 不为 ChangeSet 创建 ReviewRound 或 review 工作项，提交响应不含 `reviewRound`；
- 任务状态更新为 changeset_submitted；
- 如果需要 CI，任务进入 ci_running（ChangeSet 进入 ci_running）；
- 写 timeline。

ChangeSet、可信 Git Verification 和 CI 只是 Task development Revision 的领域证据。证据门满足后，执行者调用
`POST /tasks/{id}/stages/development/submit-review` 创建唯一代码审核轮次。

## 8. Development 审核、测试顺序及展示状态推导

Task development 当前批准后才能首次派生 verification 测试节点，代码审核和测试不并行：

```text
if development changes_requested/rejected: display = review_failed
else if development not currently approved: display = code_reviewing
else if any required test failed:            display = test_failed
else if verification not currently approved: display = testing
else:                                         display = passed
```

`passed` 表示底层交付证据已就绪；Task acceptance 当前 Revision 经独立 reviewer 批准时，服务端在批准
事务内重算完成门禁并原子进入 done。`POST /tasks/{id}/complete` 仅保留为旧客户端兼容接口，不是主流程步骤。

### 8.1 测试结果规则

提交 TestRun：

- status=passed：记录通过；
- status=failed：生成 Issue，任务展示状态变为 test_failed；
- status=blocked：生成 Issue，任务状态变为 blocked（记录 previous_status）；
- status=skipped：记录但不推动完成。

Required TestCase 必须全部有最新 passed TestRun。

## 9. 评审规则

每条 Review 必须绑定 open `reviewRoundId`，Review Round 已绑定 target id、不可变 Revision id/number、轮次和提交人。兼容 target 字段如同时提供必须与轮次一致。

Review target 为 Requirement/Design/Contract/Task：

- approved：允许进入下一阶段；若本轮固化了较旧负面 Review Issue，同时以当前不可变 Revision 和
  本次独立 approved Review 生成 trusted Resolution/Verification，并原子关闭这些 Issue；
- changes_requested：目标状态 changes_requested，并生成关联当前 Review 的 Issue；
- rejected：目标状态 changes_requested，并生成关联当前 Review 的 Issue；
- 打回后必须创建更高版本的不可变 Revision 才能重提；ReviewRound 返回
  remediationIssueIds/remediationIssueCount，负面新轮不得关闭旧 Issue。

Task `development` ReviewRound 是当前 ChangeSet 的唯一代码审核目标：

- submitted/open：ReviewRound 绑定 Task development Revision，snapshot 固化当前 ChangeSet、Git Verification
  和 CI；ChangeSet `reviewStatus` 仍为 `pending`，但不存在 ChangeSet ReviewRound；
- approved：阶段当前批准，并把当前 ChangeSet `status/reviewStatus` 投影为 `approved`；
- changes_requested/rejected：在原 Task development 节点生成 Issue，把 ChangeSet 投影为
  `changes_requested`，由新的执行 Agent 领取原节点整改并提交新 ChangeSet；
- 不允许创建新的 `target_type=changeset` ReviewRound。迁移前已关闭记录仅供审计，旧 open 轮次由
  `044_retire_changeset_reviews.sql` 关闭且其活跃 review assignment 被释放。

禁止评审自己提交的对象（SELF_REVIEW_FORBIDDEN）。

## 9.1 失败恢复与异常状态规则

- test_failed / review_failed → in_progress：Agent 修复问题后回到 in_progress 继续开发，保留原租约（不需重新 claim）；提交新 ChangeSet 时旧 ChangeSet 置为 superseded；
- blocked / context_stale：进入时服务端把当前状态存入 `previous_status`；阻塞解除或上下文刷新确认后，恢复为 `previous_status` 并清空该字段；
- done →（reopen）→ ready：`POST /tasks/{id}/reopen` 将已完成任务重新打开为 ready，原租约与 assignee 清空，必须重新 claim 才能继续开发。

## 10. Task Acceptance 批准检查

批准 Task acceptance 并完成任务必须满足：

```text
has valid changeset
Task development ReviewRound is current and approved
latest changeset reviewStatus == approved (projection of that development decision)
all required test cases have passed latest test run on latest changeset
all critical/high issues linked to task are closed
no critical conflict
context snapshot exists and is not stale
all depends_on tasks done
all linked contract baselines remain active/current
```

`GET /tasks/{id}/gates` 的 `completion` 裁决返回相同检查的 `passed/checks/missingConditions`；acceptance
提交与独立批准仍会在事务内重新计算，查询结果不是放行凭证。

否则返回：

```json
{
  "code": "COMPLETION_CHECK_FAILED",
  "details": {
    "missing": ["code_review_approved", "required_tests_passed"]
  }
}
```

兼容缺失条件名 `code_review_approved` 指 Task development 当前有效批准，不表示存在独立 ChangeSet ReviewRound。

## 11. Issue 状态规则

Issue 主链路：open → fixing → resolved → verified → closed。

- failed test 自动创建 issue（open）；
- review changes_requested 自动创建 issue（open）；
- 非手工来源和业务链接必须使用受支持对象类型，目标必须存在且与 Issue 同项目；
- 认领修复后进入 fixing；
- `POST /issues/{id}/resolve` 必须带非空 resolution，并绑定已通过服务端 Git 验证的
  fixedChangesetId 或至少一条可信 evidenceRefs，成功后进入 resolved；
- 修复与复验证据只能落在 Issue 来源和业务链接推导出的权威范围内；Resolution 中的
  fixedChangesetId/evidenceRefs 不能扩张后续复验范围；测试失败来源的执行证据必须绑定原 test case；
- resolved 后必须由独立执行者验证：`POST /issues/{id}/verify` 必须带 passed 和至少一条
  evidenceRefs；引用的执行证据必须晚于当前 Resolution 且结论一致；
  - passed=true：进入 verified；
  - passed=false：服务端置回 open，重新走修复链路；
- verified 后只有当前 Resolution 存在 trusted passed verification 才可调用
  `POST /issues/{id}/close` 关闭；
- open/fixing 可由有治理权限的人员裁决为 wont_fix / duplicate / invalid；请求必须同时携带
  枚举 reason 与非空 note，并创建结构化 RiskAcceptance；
- high/critical 的执行类 Issue 复验必须包含已通过服务端验签的 Runner 执行证据；普通版本化对象的
  Review Issue 以更新的不可变 Revision/hash + 独立 approved Review 作为领域可信证据。风险接受仅允许
  maintainer/owner 等治理角色执行；
- high/critical 的修复人与复验人必须是不同 Account；不同 API Key 或 Agent Identity
  不能绕过该职责分离；
- 严重级变更写入 append-only 历史；任务 Gate 和 high/critical 规则使用 `maxSeverity`。
  历史曾达到 high/critical 的 Issue 只能由 human maintainer/owner 通过会话降级，且必须填写理由；
- 历史最高为 critical/high 的 issue 未可信关闭时任务不能领取或完成。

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
- 按 3.1 的 Evidence + 当前 Review 真值更新 CanvasNode visual_status，不使用下游状态回染；
- 发布事件；
- 重新计算上游对象状态。

## 14. 状态转移总表（状态 × 触发命令 × 前置条件 × 目标状态）

本表与 `02_architecture/04_STATUS_MACHINES.md` v0.3 一致，并以该文档为真源；不一致时以状态机文档为准。

### 14.1 需求（Requirement）

| 当前状态 | 触发命令/事件 | 前置条件 | 目标状态 |
|---|---|---|---|
| draft | 澄清问题被创建 | 存在未答复澄清问题 | clarifying |
| clarifying | 澄清问题全部答复 | 无未答复问题 | draft |
| draft/clarifying | POST /requirements/{id}/stages/analysis/submit-review | 有验收标准且提交 Principal 持有精确的 analysis 执行占用 | submitted_for_review |
| submitted_for_review | POST /reviews（当前 reviewRoundId，approved） | 禁止自评 | ready_for_design |
| submitted_for_review | POST /reviews（当前 reviewRoundId，changes_requested/rejected） | — | changes_requested |
| changes_requested | POST /requirements/{id}/stages/analysis/submit-review | 已按意见修改并重新领取 analysis 执行占用 | submitted_for_review |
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
| design_reviewing | Design Review Round approved | 评审通过 | design_approved |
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
| submitted_for_review | POST /reviews（当前 reviewRoundId，approved） | 禁止自评 | approved |
| submitted_for_review | POST /reviews（当前 reviewRoundId，changes_requested/rejected） | — | changes_requested |
| changes_requested | POST /design-docs/{id}/submit-review | 已修改 | submitted_for_review |
| approved | POST /design-docs/{id}/freeze | 沿用已评审 Revision；不级联 Contract | frozen |
| frozen | Change Request 被接受 | — | change_pending |
| change_pending | Change Request 实施完成并重新评审通过 | — | approved → frozen |
| frozen | 废弃命令 | — | deprecated |

### 14.4 契约（Contract）

| 当前状态 | 触发命令/事件 | 前置条件 | 目标状态 |
|---|---|---|---|
| draft | POST /contracts/{id}/submit-review | 当前不可变 Revision 存在 | reviewing |
| reviewing | POST /reviews（当前 reviewRoundId，approved） | 禁止自评 | approved |
| reviewing | POST /reviews（当前 reviewRoundId，changes_requested/rejected） | — | changes_requested |
| changes_requested | 修改后 POST /contracts/{id}/submit-review | 新 Revision 存在 | reviewing |
| approved | POST /contracts/{id}/freeze | 当前已评审 Revision 存在 | frozen（创建 active Baseline，不增加 version） |
| frozen | Change Request 被接受 | — | change_pending |
| change_pending | 变更实施并重新评审通过 | — | approved → frozen |
| frozen | 废弃命令 | — | deprecated |

### 14.5 任务（Task）

| 当前状态 | 触发命令/事件 | 前置条件 | 目标状态 |
|---|---|---|---|
| draft/changes_requested | 所属全部 Requirement split 当前有效批准 | split Revision 含完整 TaskContract 且 split Review 当前批准 | ready |
| changes_requested | 在原 Requirement split 节点整改任务契约 | 生成新 Task Revision，随后重提 split | draft |
| submitted_for_review | POST /reviews（历史 open Task ReviewRound） | 仅迁移兼容 | ready/changes_requested |
| ready | POST /tasks/{id}/claim | 无有效租约、依赖 done、无 critical/high open Issue | claimed |
| claimed | POST /tasks/{id}/start | 租约有效 | in_progress |
| claimed/in_progress | POST /tasks/{id}/release | 持有租约 | ready |
| in_progress | POST /tasks/{id}/changesets | contextSnapshot 有效 | changeset_submitted |
| changeset_submitted | CI 触发 | 需要 CI | ci_running |
| changeset_submitted/ci_running | development Evidence Gate 满足并提交 Task development ReviewRound | Git verified，CI（如要求）passed | code_reviewing |
| ci_running | CI 失败 | — | in_progress（ChangeSet=ci_failed，生成 Issue） |
| code_reviewing | Task development approved | 当前有效独立批准 | testing（ChangeSet 投影 approved） |
| code_reviewing | Task development changes_requested/rejected | — | review_failed（原开发节点重开） |
| testing | required test failed | — | test_failed |
| test_failed/review_failed | 修复后继续开发 | 保留租约 | in_progress（新 ChangeSet 置旧 superseded） |
| testing | required tests 全 passed且 Task verification 当前批准 | — | passed |
| passed | POST /reviews 批准当前 Task acceptance ReviewRound | Completion Gate 通过且评审人独立 | done |
| done | POST /tasks/{id}/reopen | — | ready（需重新 claim） |
| 任意活动态 | 阻塞事件 | 存 previous_status | blocked |
| 任意活动态 | 上下文过期 | 存 previous_status | context_stale |
| blocked/context_stale | 阻塞解除/上下文刷新确认 | — | 恢复 previous_status |

`submitted_for_review` 与 `changes_requested` 保留在 canonical 枚举中以兼容存量数据；新请求不能创建无 stage
Task ReviewRound，也不能把独立 TaskContract Review 当作进入 `ready` 的门禁。

Task 租约在 `claimed/in_progress/changeset_submitted/ci_running/code_reviewing/test_failed/review_failed` 过期时，
服务端必须保留当前 ChangeSet 和原状态到 `previous_status`，清空持有人并把原开发节点恢复为 `ready`；新
Agent 领取后可以基于现有 ChangeSet 提交 canonical development ReviewRound。development 提交评审时任务
原子进入 `code_reviewing`、释放开发租约并清空 assignee，避免 Agent 死亡后留下不可领取的审核中任务。

`done` Task 以及 `done/archived` Requirement 不进入 Agent 工作池，也不能直接重新提交任一阶段；必须先走
显式 reopen。Migration 044 对尚未完成且仍依赖旧 ChangeSet Review 的交付状态执行一次原节点重排：保留
ChangeSet/TestRun，清除旧 ChangeSet 审核投影并回到 `ready`，要求在新 development 节点重新完成对抗评审；
历史终态只作为只读完成投影保留，不伪造新的 ReviewRound。

### 14.6 ChangeSet

| 当前状态 | 触发命令/事件 | 前置条件 | 目标状态 |
|---|---|---|---|
| created | 提交完成 | 校验通过 | submitted |
| submitted | CI 触发 | — | ci_running |
| ci_running | CI 通过/失败 | — | ci_passed / ci_failed |
| submitted/ci_passed | Task development approved | — | approved |
| submitted/ci_passed | Task development changes_requested/rejected | — | changes_requested |
| 任意非 approved | 同任务新 ChangeSet 提交 | — | superseded |

ChangeSet `code_reviewing` 仅为历史兼容状态；新流程的审核中状态属于 Task development ReviewRound，不回写为
独立 ChangeSet 审核状态。

### 14.7 Issue

| 当前状态 | 触发命令/事件 | 前置条件 | 目标状态 |
|---|---|---|---|
| open | 认领修复 | — | fixing |
| open / fixing | POST /issues/{id}/resolve | 非空 resolution + verified fixedChangesetId 或可信 evidenceRefs | resolved |
| resolved | POST /issues/{id}/verify（passed=true） | 独立验证者 + 当前 Resolution 后产生且结论一致的可信执行证据 | verified |
| resolved | POST /issues/{id}/verify（passed=false） | 独立验证者 + 当前 Resolution 后产生且结论一致的可信执行证据 | open（服务端置回） |
| verified | POST /issues/{id}/close | 当前 Resolution 存在 trusted passed verification | closed |
| open / fixing | POST /issues/{id}/close（带 reason） | 治理角色 + reason + 非空 note；生成 RiskAcceptance | wont_fix / duplicate / invalid |
| open / fixing | 较新 Revision 的独立 Review approved | ReviewRound 已固化同目标旧负面 Review Issue，Revision/hash 未漂移 | resolved → verified → closed（同事务可信证据链） |

### 14.8 变更请求（ChangeRequest）

| 当前状态 | 触发命令/事件 | 前置条件 | 目标状态 |
|---|---|---|---|
| created | POST /change-requests/{id}/analyze | — | analyzing |
| analyzing | POST /change-requests/{id}/accept | 影响分析完成 | accepted |
| analyzing/created | POST /change-requests/{id}/reject | — | rejected |
| accepted | POST /change-requests/{id}/implement | — | implementing → implemented |
| implemented | POST /change-requests/{id}/close | 相关对象已更新 | closed |
