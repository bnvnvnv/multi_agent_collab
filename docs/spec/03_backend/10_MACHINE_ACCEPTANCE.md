# 10_MACHINE_ACCEPTANCE - 契约驱动的可信机器验收

版本：v2.0
日期：2026-07-11
状态：规范性设计；机器验收门只认 Trusted Runner 的签名 Attestation 投影。

## 1. 目标与证据等级

机器验收回答“指定 ChangeSet 的指定 commit 是否由项目信任的 Runner 按指定 Job 规格执行并报告
通过”。它不替代需求、契约和测试用例评审，也不证明测试 oracle 本身正确。

TestRun 分为两个证据等级：

| 来源 | `trustStatus` | 可满足普通测试门 | 可满足 `machineAcceptanceRequired` |
|---|---|---|---|
| Human/Agent 调用 `POST /tasks/{taskId}/test-runs` | `legacy_untrusted` | 按现有测试规则决定 | 否 |
| `runner-jobs/{jobId}/complete` 验签后投影 | `verified` | 是 | 是 |

普通 TestRun 请求中的 `executedCommitSha` 和 `machineEvidence` 只用于兼容展示与审计；调用方自填
这些字段不会升级 trustStatus，也不能绕过机器门。权威 TestRun 必须同时有 verified
`runner_attestation`、`attestation_id`、verified trustStatus 和 executedCommitSha。

## 2. 可信度结论

| # | 攻击面 | 平台已强制的约束 | 剩余边界 |
|---|---|---|---|
| A1 | 实现者写永真断言或只检查 200 | executionSpec 只能引用任务已锁定 Contract；Job 固定 specDigest；通过要求 exitCode=0 且全部 checks=passed | 平台不能从签名反推出 Runner 确实执行了完整 schema 校验；Runner 实现与用例/契约评审仍是信任根 |
| A2 | 跑旧代码或错误分支 | Job 只从 verified ChangeSet 创建并固定 Git Verifier 的 head commit；payload commit 必须精确匹配 | 被攻陷的 Runner 仍可能虚假声称执行；需沙箱、外部日志和制品核对 |
| A3 | 人工伪造 machineEvidence | 直接 TestRun 永远是 legacy_untrusted；机器门只查 verified Attestation 投影 | 关闭项目机器门是显式管理员策略变更，必须审计 |
| A4 | Job 领取后篡改规格或重放结果 | Job 执行输入由数据库触发器保护；nonce、lease、specDigest、唯一 Attestation 和签名共同防篡改/重放 | 当前 executionSpec 仅引用 contractId，未强制保存 frozen baseline/version；Contract 重冻结后的跨版本绑定仍需补强 |
| A5 | executionSpec 发起 SSRF/任意调用 | 创建用例时 contractId 必须属于 `task_contract_links`，输入不允许提供 baseUrl | 实际网络出口与目标解析由 Runner 控制；Runner 必须使用隔离网络和平台分配环境 |
| A6 | 环境版本脱锚 | Job 有环境时固定 environment id + provider generation，payload 必须精确匹配 | 当前允许 environment=null；此类证据只证明 Runner 身份与 commit/spec 绑定，不证明受管环境代次 |
| A7 | 租约抢占后旧 Runner 晚到 | 过期 Job 可重新 claim 并轮换 nonce；complete 校验当前租约持有者和有效期 | Runner 必须在 lease 冲突后丢弃旧结果，不能继续重试旧 payload |

因此，`verified` 的精确定义是“平台验证了受信 Runner 对绑定 Job 的签名声明”，不是“平台亲自
观察了每条网络调用”。UI、API 和验收报告不得把两者混写。

## 3. 结构化规格与 Job

### 3.1 Contract 与 TestCase

- `contracts.machine_verifiable`：冻结时计算；API Contract 具有可执行 method/path 和
  request/response schema 时可标记为机器可验；
- `test_cases.execution_spec`：

```json
{
  "snapshotId": "optional",
  "calls": [
    {
      "contractId": "uuid",
      "name": "optional",
      "input": {
        "pathParams": { "id": "1" },
        "query": { "expand": "items" },
        "body": {}
      },
      "expect": {
        "status": 200,
        "bodyAssert": [
          { "path": "$.id", "exists": true },
          { "path": "$.status", "equals": "active" }
        ]
      },
      "save": { "resourceId": "$.body.id" }
    }
  ]
}
```

`calls` 至少一项；每项 contractId 在创建 TestCase 时验证为任务已锁定 Contract。作者可以增加
断言，但可信 Runner 还应执行冻结 Contract 的 response schema 校验，并把每个必要检查作为
`results.checks` 的独立条目返回。多步用例可通过 `save` 保存 JSON path 结果，具体变量替换语法
由 Runner 实现版本化管理。

### 3.2 Acceptance Runner Job

对 required、active 且具有 executionSpec 的 TestCase，系统在已验证 ChangeSet 上创建一个
`jobType=acceptance` Job。Job spec 至少固定：

- projectId、taskId、changesetId、testCaseId；
- verified head commit；
- TestCase executionSpec；
- `machineAcceptanceRequired`、all-checks-passed、zero-exit-code policy；
- 可用测试环境的 id 与 provider generation，或明确的 `null`；
- 对完整 spec 计算的 `sha256` specDigest。

相同 ChangeSet、TestCase 与 specDigest 幂等去重。TestCase 在活跃 verified ChangeSet 之后创建时
也会补建 Job。Job 的上述执行输入落库后不可修改。

## 4. 权威执行流程

1. 设计期：冻结 Contract，并通过评审确认机器可执行 schema 与语义断言。
2. 拆任务期：创建 required TestCase 和结构化 executionSpec；服务端验证其 Contract 归属。
3. 提交期：ChangeSet 先经 Git Verifier；成功后为符合条件的 TestCase 创建 Acceptance Job。
4. 领取期：具备 `acceptance` capability 的 Trusted Runner 调用
   `POST /runner-jobs/claim`，取得不可变 spec、specDigest、commit、环境绑定、nonce 和租约。
5. 执行期：Runner 按精确 commit 部署，在绑定环境中执行 Contract schema 校验和用例断言；长任务
   调用 heartbeat。
6. 提交期：Runner 以 Ed25519 对 canonical payload 签名，调用
   `POST /runner-jobs/{jobId}/complete`。payload 必须原样带回 jobId、nonce、specDigest、commit、
   environment id/generation、exitCode、checks、制品哈希及可选 actualResult/failureReason/logs。
7. 投影期：服务端完成租约、绑定、签名和重放校验后推导 passed/failed，原子写入不可变
   Attestation 与 verified TestRun，并重算任务交付状态。
8. 完成期：项目开启机器验收门时，每个 required 且有 executionSpec 的用例必须在活跃
   ChangeSet 上具有通过的 verified TestRun；否则 `complete` 返回缺失条件
   `machine_acceptance_passed`。

结果失败时，平台创建 `sourceType=test_run`、默认 high 的 Issue，并关联 Task 与 ChangeSet。
ChangeSet 已 superseded 时，晚到 Attestation 仍保留证据，但不推进状态、不创建失败 Issue。

## 5. API 与兼容语义

权威 Runner 控制面和数据面见 `09_CI_INTEGRATION.md`；机器验收使用同一组
`/trusted-runners` 与 `/runner-jobs/*` 端点，不另设可直接写入可信 TestRun 的后门。

- `GET /acceptance/pending?projectId=` 是旧客户端的只读观察视图。它不分配租约、不返回 nonce，
  不能替代 `/runner-jobs/claim`。
- `POST /tasks/{taskId}/test-runs` 保留人工/Agent 测试记录能力。即使提交
  `executedCommitSha` 和 `machineEvidence`，记录仍是 `legacy_untrusted`。
- Runner API Key 必须绑定 Trusted Runner，只能使用 claim/heartbeat/complete scopes；Human、
  Agent 与 Runner Principal 不可互换。
- complete 不接受客户端指定 `passed`；服务端只从 exitCode 与 checks 推导结果。

## 6. 环境与网络约束

有受管环境时，Job 固定 `test_environments.id` 和 `provider_generation`。Runner 必须验证环境仍为
该代、只把 Contract path 解析到该环境的允许 base URL，并禁止 executionSpec 覆盖 scheme、host
或 port。平台 complete 会拒绝 environment id/generation 与 Job 不一致的 Attestation。

`environment=null` 当前为兼容模式，不提供受管环境代次证明。对安全敏感项目，Owner 应在 Runner
侧拒绝此类 Acceptance Job，直到受管环境可用；平台后续应把“机器门开启时环境不得为空”提升为
服务端 Job 创建/完成约束。

测试数据快照的应用、环境 claim/release 与 Acceptance Job 租约是不同资源锁；Runner 必须保证
失败时释放环境，不能通过伪造 blocked/passed 绕过 Job complete 的签名和结果推导。

## 7. 可观测性与失败恢复

- Job 创建、领取和 Attestation 验证成功均写 Timeline；失败/阻塞投影生成 Issue；
- 204 claim 表示当前无匹配任务，Runner 应指数退避；
- heartbeat 或 complete 返回 `RUNNER_LEASE_EXPIRED` 后必须重新 claim，旧 nonce 不得复用；
- `RUNNER_SPEC_MISMATCH`、`RUNNER_COMMIT_MISMATCH`、`RUNNER_ENVIRONMENT_MISMATCH` 表示本地
  执行上下文已失效，应丢弃结果并重新部署；
- `ATTESTATION_REPLAY` 表示 Job 或签名已消费，Runner 应查询平台状态，不能改 nonce 后重报；
- Runner 宕机不会自动关闭机器门；任务保持待验，管理员如需降级必须显式更新项目策略并留下
  Timeline。

## 8. 尚未闭合的高保证项

以下能力未由当前服务端密码学链独立保证，验收报告必须如实列为剩余风险：

1. executionSpec 对 frozen Contract baseline/version 的强制引用；
2. 平台验证 Runner checks 覆盖全部必需 response schema 与 policy，而非只验证“所报 checks 全绿”；
3. `machineAcceptanceRequired=true` 时强制使用非 null 的受管环境 generation；
4. 制品内容的外部拉取与 hash 重算、透明日志或远程证明；
5. 官方 Runner 参考实现的沙箱、网络 allowlist、私钥轮换和端到端一致性测试。

这些缺口不允许用调用方自填 `machineEvidence` 补偿。它们应作为后续安全增强进入结构化 Issue 与
验收清单，而不是留在非规范性备注中。
