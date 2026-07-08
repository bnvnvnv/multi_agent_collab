# 10_MACHINE_ACCEPTANCE — 契约驱动的机器验收（设计 v1.0，含对抗审核修订）

日期：2026-07-08。背景：commit 绑定解决了"跑的代码=变更集的代码"，但"代码实现了对应功能"
仍靠人审+声明。本设计把 00_START_HERE §2.2"JSON 给 Agent 自动化执行"执行到底：
设计期把契约写成可执行规格，拆任务期用例带结构化执行规格，验收期由独立 Runner
按冻结契约逐条调用断言并落带机器证据的 TestRun。

## 1. 对抗审核发现与修订（先攻后设计）

| # | 攻击 | 修订 |
|---|---|---|
| A1 | 循环自证：实现者自填期望值可写永真断言（只验 200） | **responseSchema 校验由 Runner 内置强制**（继承自冻结契约，用例作者只能加断言不能减）；executionSpec 骨架由系统从契约生成 |
| A2 | 环境版本脱锚（最致命）：环境里跑的代码版本无从知晓 | TestRun 增 `executedCommitSha`（服务端校验 ∈ 变更集 commit 集合，否则 409 EXECUTION_COMMIT_MISMATCH）；Runner 职责=按 sha 起服务再跑 |
| A3 | 人工声明旁路：同伙人工报 passed 绕过机器验收 | 项目级 `machineAcceptanceRequired`：开启后 required 且机器可验的用例，**只认带机器证据的 passed**（complete 新条件 machine_acceptance_passed） |
| A4 | 契约重冻结后用例脱版 | executionSpec 锚定 contractId；Runner 执行前比对任务锁定版本与当前冻结版本，不一致报 stale 不执行 |
| A5 | SSRF/任意调用 | calls 只允许引用**任务锁定的契约 id**（创建时校验 ∈ task_contract_links），path 取冻结契约、baseUrl 取领取的测试环境——作者无法指定目标地址 |
| A6 | 环境故障误伤任务状态 | Runner 区分：环境不可用→不写 run、释放环境重试；setup 调用失败→写 blocked run（确需人看） |

降级决策：多步用例支持最小变量模板（`save: {orderId: '$.body.id'}` → 后续 `$orderId`）；
冻结校验只**标记** `machineVerifiable` 不阻断（存量契约不卡死）；page/data 契约一期不可机器验收。

## 2. 数据与规格

- `contracts.machine_verifiable`：freeze 时计算（api 类型且 schemaJson 含
  method/path/requestSchema/responseSchema）；
- `test_cases.execution_spec JSONB`：`{snapshotId?, calls: [{contractId, name?, input:
  {pathParams?, query?, body?}, expect: {status, bodyAssert: [{path, equals?/exists?}]},
  save?: {var: jsonPath}}]}`——contractId 必须属于任务锁定契约；
- `test_runs.executed_commit_sha` + `machine_evidence JSONB`（请求/响应捕获）：两者齐备
  即"机器执行"；executedCommitSha 必须 ∈ 该变更集 commit 集合；
- `projects.machine_acceptance_required`：经 `POST /projects/{id}/ci-config` 一并配置。

## 3. 流程与门

1. 设计期：契约带 request/responseSchema → freeze 标记 machineVerifiable；
2. 拆任务期：用例创建可带 executionSpec（骨架可由契约生成，后续 suggest-split 集成）；
3. 验收期：Runner 经 `GET /acceptance/pending` 领活（含 commitShas 与待验用例）→ 按 sha
   部署 → claim 测试环境 →（可选 apply-snapshot）→ 逐 call 执行：契约 responseSchema
   强制校验 + 用例增量断言 → `POST /tasks/{id}/test-runs` 带 executedCommitSha +
   machineEvidence；
4. complete：`machineAcceptanceRequired` 开启时，required×machineVerifiable 用例的最新
   执行必须是 machine passed，否则 missingConditions 含 `machine_acceptance_passed`。

## 4. 边界（如实）

oracle 问题仍在：机器验收证明"实现忠实于冻结契约与设计用例"，不证明"契约/用例本身正确"
——需求→契约的意图对齐仍归评审。Runner 参考实现（部署+执行引擎）为 Phase B。
