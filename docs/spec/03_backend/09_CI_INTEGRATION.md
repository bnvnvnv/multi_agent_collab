# 09_CI_INTEGRATION - 可信 Runner 与 CI Attestation

版本：v2.0
日期：2026-07-11
状态：规范性设计，Runner Job 与签名 Attestation 为唯一权威机器证据路径。

## 1. 目标与信任边界

CI 执行器仍是平台外部进程，但 CI 结果不能由开发 Agent、普通 API Key 或人工回调直接变成
可信结果。项目 Owner 必须先注册 Trusted Runner，系统再把已验证 ChangeSet 转换为不可变
Runner Job；Runner 领取租约、执行指定 commit，并用 Ed25519 私钥签署 Attestation。

机器门只接受同时满足以下条件的 `ci_runs`：

- 由 `runner-jobs/{jobId}/complete` 投影生成；
- `attestation_id` 指向状态为 `verified` 的不可变 Attestation；
- `trust_status = verified`；
- 绑定当前活跃 ChangeSet 的已验证 commit。

| 非权威声明 | 权威 Runner 证据 |
|---|---|
| 普通 Agent 直接提交 status、logs、reportHash | 服务端从签名 payload 的 exitCode 与 checks 推导 passed/failed |
| 分支名或调用方自填 commit | Job 固定 Git Verifier 验证过的 head commit |
| 调用方自填运行规格 | Job 保存不可变 spec 与 `sha256` specDigest |
| 长期共享 API Key | API Key 绑定单一 Runner，且只有 claim/heartbeat/complete scope |
| 可重复回调 | 单 Job 单 Attestation、一次性 nonce、租约与签名重放约束 |

签名证明“哪个已注册 Runner 对哪份结果负责”，不能证明 Runner 主机没有被攻陷，也不能独立
证明它确实执行了 payload 中声称的命令。生产环境仍需隔离 Runner、保护私钥、限制出网和保留
外部日志/制品；这些是平台信任边界，不应被描述为密码学已解决的问题。

## 2. 生命周期

### 2.1 Owner 注册与撤销

项目 Owner 通过 `POST /projects/{projectId}/trusted-runners` 注册：

- Runner 名称与能力（`ci`、`acceptance`）；
- Ed25519 公钥、调用方管理的 `keyId` 和强制过期时间；
- Runner API Key 名称与强制过期时间。

创建请求必须带 `Idempotency-Key`。明文 Runner API Key 在首次成功响应及其后 10 分钟内使用
相同 Key 的同请求重放时可恢复；恢复窗口过期后返回 `null`，不会重复创建 Runner。服务端长期只
保存 Key 哈希，幂等快照不保存明文，短期恢复密文使用 AES-256-GCM。API Key 固定绑定
`boundRunnerId`，固定 scopes 为
`runner_job:claim`、`runner_job:heartbeat`、`runner_job:complete`，不能作为 Human 或 Agent
Principal 使用。

`GET /projects/{projectId}/trusted-runners` 和 `DELETE /trusted-runners/{runnerId}` 仅允许项目
Owner。撤销会原子撤销 Runner、其活动签名公钥和 API Key，并取消它当前领取的 Job；已落库的
Attestation 保持不可变，供审计追溯。

注册唯一性冲突是可恢复的业务冲突，不能泄漏成 500：同项目 active Runner 归一化名称冲突返回
409 `TRUSTED_RUNNER_NAME_CONFLICT`；Ed25519 公钥 fingerprint 已被使用返回 409
`RUNNER_SIGNING_KEY_CONFLICT`；其他注册唯一性冲突返回
`TRUSTED_RUNNER_REGISTRATION_CONFLICT`。响应 `details` 只包含冲突字段和下一动作，不返回数据库
约束名、API Key、nonce 或其他项目的 Runner 身份。

### 2.2 Job 生成

系统只为通过 Git Verifier 的 ChangeSet 创建 Runner Job：

- 项目 `ciRequired=true` 时创建一个 `jobType=ci` Job；
- 每次 `ciRequired` 实际切换都递增项目 `ciPolicyRevision`，该版本进入 Job policy/spec；
- 每个 required、active 且有 `executionSpec` 的测试用例创建一个
  `jobType=acceptance` Job；
- Job 固定 project/task/changeset/testCase、commit、环境 id/generation、policy、spec 和
  specDigest；数据库禁止后续修改这些执行输入；
- 同一 jobType、ChangeSet、testCase 与 specDigest 组合幂等去重；
- ChangeSet 已 superseded 时不再可领取。

项目可以在已有活跃 ChangeSet 后开启 CI。配置命令必须在一个事务中锁定项目策略、为全部当前
且 Git Verification 为 `verified` 的 ChangeSet 补建 Job、把 `ci_status` 投影为 `pending`，并
重新计算 Task 状态。ChangeSet 最终提交按“项目策略共享锁 → Task 写锁”的固定顺序执行，因此与
并发配置切换串行化，禁止出现 `ci_running` 但没有可领取 Job。若存在不可信当前 ChangeSet，整条
配置命令返回 409 并回滚，不得只更新开关。

### 2.3 领取、保活与完成

```text
提交 Agent                   平台                              Trusted Runner
    | 提交 ChangeSet           |                                     |
    |------------------------->| Git 验证后创建不可变 Runner Job       |
    |                          |<-- POST /runner-jobs/claim ----------|
    |                          |    200: job + nonce / 204: 无任务     |
    |                          |<-- POST .../heartbeat ---------------|
    |                          |    延长当前 Runner 的有效租约           |
    |                          |<-- POST .../complete -----------------|
    |                          |    keyId + payload + Ed25519 signature |
    |                          | 验签、推导结果、写 Attestation/CiRun    |
    |                          | 更新交付状态；失败时创建 Issue           |
```

`claim` 使用数据库行锁和 `SKIP LOCKED` 原子领取，Runner 只能领取自身项目及自身 capability
覆盖的 Job。租约为 30 到 900 秒，默认 300 秒；领取时返回一次性 nonce，数据库只保存其哈希。
租约过期后其他 Runner 可以重新领取，旧 nonce 立即失效。

Runner 对以下 canonical JSON payload 的 UTF-8 字节直接做 Ed25519 签名：对象 key 递归按字典序
排列，数组保持顺序，不允许 `undefined` 或非有限数字，不插入额外空白。

```json
{
  "version": 1,
  "jobId": "uuid",
  "nonce": "claim 返回的一次性 nonce",
  "specDigest": "sha256:<64 hex>",
  "commitSha": "Job 固定的 commit",
  "environment": { "id": "uuid", "generation": 1 },
  "results": {
    "exitCode": 0,
    "checks": [{ "name": "test", "status": "passed", "durationMs": 123 }],
    "summary": "optional",
    "logs": "optional",
    "runUrl": "https://ci.example/run/1"
  },
  "artifactHashes": { "report": "sha256:<64 hex>" }
}
```

没有绑定环境时 `environment` 必须为 `null`。调用方不得提交顶层 result status；服务端仅在
`exitCode == 0` 且全部 check 都为 `passed` 时推导 `passed`，否则推导 `failed`。

完成命令按顺序校验 Runner Principal、scope、Job 租约持有者、租约有效期、jobId、nonce、
specDigest、commit、environment id/generation、活动 signing key、Ed25519 签名和重放约束。
任一校验失败都不得写 CiRun、不得推进状态，也不得创建成功时间线。

## 3. API 与安全语义

| 端点 | Principal / 权限 | 语义 |
|---|---|---|
| `POST /projects/{projectId}/ci-config` | Human Account；项目管理员；`project:update` | 幂等切换 CI/机器验收策略并原子对账既有 ChangeSet |
| `POST /projects/{projectId}/trusted-runners` | Human Account；项目 Owner；`runner:create` | 注册 Runner、公钥和专用 API Key；要求 Idempotency-Key |
| `GET /projects/{projectId}/trusted-runners` | Human Account；项目 Owner | 分页列出 Runner，不返回公钥正文或明文 API Key |
| `DELETE /trusted-runners/{runnerId}` | Human Account；项目 Owner；`runner:delete` | 撤销 Runner 及其活动凭证 |
| `POST /runner-jobs/claim` | Runner Bearer；`runner_job:claim` | 原子领取；有任务返回 200，无任务返回 204 |
| `POST /runner-jobs/{jobId}/heartbeat` | 当前租约 Runner；`runner_job:heartbeat` | 延长有效租约 |
| `POST /runner-jobs/{jobId}/complete` | 当前租约 Runner；`runner_job:complete` | 验证签名 Attestation 并投影结果 |

典型冲突错误包括 `RUNNER_LEASE_EXPIRED`、`RUNNER_JOB_MISMATCH`、
`RUNNER_NONCE_MISMATCH`、`RUNNER_SPEC_MISMATCH`、`RUNNER_COMMIT_MISMATCH`、
`RUNNER_ENVIRONMENT_MISMATCH` 和 `ATTESTATION_REPLAY`。签名 Key 不存在、已撤销、已过期或
签名错误返回 403；Runner 或 Job 不存在返回相应 401/404。错误响应均不得泄露 nonce、私钥或
API Key。

high/critical Issue 的独立复验若只有普通 TestRun、Git Verification 或 ChangeSet 证据，返回
409 `TRUSTED_EXECUTION_EVIDENCE_REQUIRED`。`details.requiredEvidence` 必须明确接受的引用类型、
`verified` 信任状态、未撤销要求、期望结果、Resolution 时间下界与修复 ChangeSet；
`details.nextActions` 必须给出启用/对账 CI、Runner claim/complete 和重试 Issue verify 的端点。

### 3.1 兼容端点

- `GET /ci/pending?projectId=` 仅为旧客户端的只读观察视图。它不建立排他领取、租约或 nonce，
  不能替代 `/runner-jobs/claim`。
- `POST /changesets/{changesetId}/ci-runs` 已废弃并固定拒绝 403。任何普通身份直接上报的
  CI 结果都不能成为可信机器证据。
- Webhook 只能用于唤醒外部执行器；执行器仍必须领取 Runner Job 并提交签名 Attestation。

## 4. 状态联动

- 项目开启 CI 后，活跃 ChangeSet 没有最新 verified+passed CiRun 时，任务停在
  `ci_running`；legacy/untrusted 记录不能开门。
- verified+passed 完成后，development Evidence Gate 才可能满足；执行者提交 Task development ReviewRound，
  任务展示为 `code_reviewing`。只有该阶段当前批准后才派生测试，不从 CI 直接跳到 `testing/passed`。
- verified+failed 会写 CiRun，把可回退的 `ci_running` 任务转回 `in_progress`，并创建
  `sourceType=ci_run` 的 high Issue；随后重新计算上游状态。
- Attestation 完成时 ChangeSet 若已 superseded，证据仍落库并标记 `superseded=true`，但不
  改任务状态、不创建失败 Issue。
- `complete` 门要求当前活跃 ChangeSet 存在 verified+passed CiRun，缺失条件为 `ci_passed`。
- 关闭 `ciRequired` 是项目管理员的显式策略变更，必须写 Timeline；系统不会因 Runner 宕机
  自动 fail-open。
- 关闭 CI 会取消未完成 Job、清空当前 ChangeSet 的 `ci_status` 展示投影并重算 Task；重新开启时
  递增 `ciPolicyRevision` 并创建新 Job，旧 `cancelled` Job、claim 和 nonce 永不复活。

## 5. 数据与不可变性

- `trusted_runners`：项目归属、能力、状态和 Owner；
- `runner_signing_keys`：Ed25519 公钥、fingerprint、有效期和撤销状态；
- `api_keys.bound_runner_id`：Runner 专用 Principal 绑定；
- `runner_jobs`：不可变执行输入、specDigest、租约、nonce hash、结果和 Attestation 引用；
- `projects.ci_policy_revision`：CI 开关实际切换时单调递增，并进入 CI Job specDigest；
- `runner_attestations`：canonical payload、payloadHash、签名和 verified 时间；禁止更新、删除、
  truncate，且 job、payloadHash、signingKey+signature 均有唯一约束；
- `ci_runs.attestation_id` + `trust_status`：权威投影；历史直报数据保持
  `legacy_untrusted`，不参与门控。

所有注册、撤销、Job 创建/领取和 Attestation 验证成功行为写入 Timeline；凭证管理行为同时写
Audit。Runner 私钥永远不上传平台。

## 6. 外部 CI 适配

Jenkins、GitHub Actions 或本地常驻进程应实现同一薄适配器：

1. 安全加载 Runner API Key 和对应 Ed25519 私钥；
2. 循环调用 `POST /runner-jobs/claim`，每次领取使用新的 `Idempotency-Key`；网络超时只能以相同
   Key 和请求体重试，以便在租约有效期内恢复同一个 nonce；204 时退避；
3. 严格按 Job commit checkout，不按 branch 最新值执行；
4. 长任务按租约周期 heartbeat；
5. 根据 `jobType` 执行 CI 或验收规格，生成 checks 与制品哈希；
6. canonicalize payload、签名并调用 complete；
7. 对租约过期、nonce/spec/commit/environment 冲突停止重试旧结果并重新 claim；complete 网络
   超时必须使用相同 `Idempotency-Key` 和 payload 重试，服务端返回原响应。改用新 Key 或不带 Key
   重放已消费的 Attestation 会得到 `ATTESTATION_REPLAY`，此时应查询平台状态而非生成新声明。

Webhook/outbox 的送达不属于证据链，也不能携带 Runner 私钥；其失败只影响唤醒延迟，轮询 claim
是可靠兜底。
