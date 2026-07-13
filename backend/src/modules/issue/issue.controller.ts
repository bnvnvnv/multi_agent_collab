import { Router } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool, withTransaction } from '../../database/db.js';
import {
  requireScope, assertProjectRole, assertProjectCapability, assertNotSameActor, type AuthContext,
} from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { withIdempotency, writeTimeline } from '../../common/infra.js';
import { assertTransition } from '../../common/state-machine.js';
import { ESCALATION_LIMIT, escalateAndBlockTask } from './escalation.js';

export const issueRouter = Router();

const severityEnum = z.enum(['low', 'medium', 'high', 'critical']);
const sourceTypeEnum = z.enum(['test_run', 'review', 'conflict', 'manual']);
const evidenceTypeEnum = z.enum(['git_verification', 'runner_attestation', 'ci_run', 'test_run', 'changeset']);
const ISSUE_LINK_TARGET_TYPES = [
  'requirement', 'feature', 'design_doc', 'contract', 'task', 'changeset',
  'test_case', 'test_run', 'review', 'conflict', 'ci_run',
] as const;
const issueLinkTargetTypeEnum = z.enum(ISSUE_LINK_TARGET_TYPES);
const evidenceRefSchema = z.object({ type: evidenceTypeEnum, id: z.string().uuid() });
const evidenceRefsSchema = z.array(evidenceRefSchema).max(50).superRefine((refs, ctx) => {
  const seen = new Set<string>();
  refs.forEach((ref, index) => {
    const key = `${ref.type}:${ref.id}`;
    if (seen.has(key)) {
      ctx.addIssue({ code: 'custom', message: '证据引用不得重复', path: [index] });
    }
    seen.add(key);
  });
});
/** open/fixing 阶段可裁决的终态（04_STATUS_MACHINES §9）。 */
const VERDICT_REASONS = ['wont_fix', 'duplicate', 'invalid'] as const;

export interface AutoIssueInput {
  projectId: string;
  title: string;
  description?: string | null;
  // escalation：打回循环超限自动升级；ci_run：CI 失败自动建单（09_CI_INTEGRATION）。
  sourceType: 'test_run' | 'review' | 'conflict' | 'manual' | 'escalation' | 'ci_run';
  sourceId?: string | null;
  severity: string;
  ownerAccountId?: string | null;
  ownerAgentId?: string | null;
  links?: Array<{ targetType: z.infer<typeof issueLinkTargetTypeEnum>; targetId: string; relationType?: string }>;
}

const TARGET_TABLES: Record<z.infer<typeof issueLinkTargetTypeEnum>, { table: string; live?: boolean }> = {
  requirement: { table: 'requirements', live: true },
  feature: { table: 'features', live: true },
  design_doc: { table: 'design_docs', live: true },
  contract: { table: 'contracts', live: true },
  task: { table: 'tasks', live: true },
  changeset: { table: 'changesets' },
  test_case: { table: 'test_cases' },
  test_run: { table: 'test_runs' },
  review: { table: 'reviews' },
  conflict: { table: 'conflicts' },
  ci_run: { table: 'ci_runs' },
};

const SOURCE_TARGET_TYPES: Record<Exclude<AutoIssueInput['sourceType'], 'manual'>, z.infer<typeof issueLinkTargetTypeEnum>> = {
  test_run: 'test_run',
  review: 'review',
  conflict: 'conflict',
  escalation: 'task',
  ci_run: 'ci_run',
};

async function assertTargetInProject(
  client: pg.PoolClient,
  projectId: string,
  targetType: z.infer<typeof issueLinkTargetTypeEnum>,
  targetId: string,
  label: '来源' | '关联',
): Promise<void> {
  const target = TARGET_TABLES[targetType];
  const row = (
    await client.query(
      `SELECT project_id FROM ${target.table} WHERE id = $1${target.live ? ' AND deleted_at IS NULL' : ''}`,
      [targetId],
    )
  ).rows[0];
  if (!row) throw Errors.validation(`Issue ${label}对象不存在`, { targetType, targetId });
  if (row.project_id !== projectId) {
    throw Errors.validation(`Issue ${label}对象必须属于同一项目`, {
      targetType,
      targetId,
      issueProjectId: projectId,
      targetProjectId: row.project_id,
    });
  }
}

async function validateIssueSourceAndLinks(client: pg.PoolClient, input: AutoIssueInput): Promise<void> {
  if (input.sourceType === 'manual') {
    if (input.sourceId) throw Errors.validation('手工 Issue 不得伪造业务来源');
  } else {
    if (!input.sourceId) throw Errors.validation(`${input.sourceType} Issue 必须绑定来源对象`);
    await assertTargetInProject(
      client,
      input.projectId,
      SOURCE_TARGET_TYPES[input.sourceType],
      input.sourceId,
      '来源',
    );
  }
  for (const link of input.links ?? []) {
    await assertTargetInProject(client, input.projectId, link.targetType, link.targetId, '关联');
  }
}

/**
 * 写入 Issue + 关联 + timeline（issue.created）。供测试失败 / 评审打回自动建 Issue
 * 与手工创建共用；必须在写事务内调用。
 */
export async function insertIssue(
  client: pg.PoolClient,
  auth: AuthContext,
  input: AutoIssueInput,
): Promise<Record<string, unknown>> {
  await validateIssueSourceAndLinks(client, input);
  const row = (
    await client.query(
      `INSERT INTO issues (project_id, title, description, source_type, source_id, severity,
         owner_account_id, owner_agent_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
      [
        input.projectId, input.title, input.description ?? null, input.sourceType,
        input.sourceId ?? null, input.severity, input.ownerAccountId ?? null, input.ownerAgentId ?? null,
      ],
    )
  ).rows[0];
  for (const link of input.links ?? []) {
    await client.query(
      `INSERT INTO issue_links (issue_id, target_type, target_id, relation_type) VALUES ($1,$2,$3,$4)
       ON CONFLICT DO NOTHING`,
      [row.id, link.targetType, link.targetId, link.relationType ?? 'relates_to'],
    );
  }
  await writeTimeline(client, auth, {
    projectId: input.projectId,
    eventType: 'issue.created',
    targetType: 'issue',
    targetId: row.id,
    summary: `创建 Issue「${input.title}」（${input.severity}，来源 ${input.sourceType}）`,
    payload: { severity: input.severity, sourceType: input.sourceType, sourceId: input.sourceId ?? null },
  });
  return row;
}

async function loadIssue(db: pg.Pool | pg.PoolClient, id: string, forUpdate = false) {
  const row = (
    await db.query(`SELECT * FROM issues WHERE id = $1${forUpdate ? ' FOR UPDATE' : ''}`, [id])
  ).rows[0];
  if (!row) throw Errors.notFound('Issue', id);
  return row;
}

function toIssue(r: Record<string, unknown>) {
  const issue = {
    id: r.id, seq: r.seq, projectId: r.project_id, title: r.title, description: r.description,
    sourceType: r.source_type, sourceId: r.source_id ?? null,
    severity: r.severity, maxSeverity: r.max_severity ?? r.severity, status: r.status,
    ownerAccountId: r.owner_account_id ?? null, ownerAgentId: r.owner_agent_id ?? null,
    metadata: r.metadata ?? {}, createdAt: r.created_at, updatedAt: r.updated_at,
    currentResolutionId: r.current_resolution_id ?? null,
    closedAt: r.closed_at ?? null,
  };
  return Array.isArray(r.links) ? { ...issue, links: r.links } : issue;
}

function toResolution(r: Record<string, unknown>) {
  return {
    id: r.id,
    issueId: r.issue_id,
    resolutionNumber: r.resolution_number,
    resolution: r.resolution,
    fixedChangesetId: r.fixed_changeset_id ?? null,
    evidenceRefs: r.evidence_refs ?? [],
    trustStatus: r.trust_status,
    resolvedByAccountId: r.resolved_by_account_id ?? null,
    resolvedByApiKeyId: r.resolved_by_api_key_id ?? null,
    resolvedByAgentId: r.resolved_by_agent_id ?? null,
    createdAt: r.created_at,
  };
}

function toVerification(r: Record<string, unknown>) {
  return {
    id: r.id,
    issueId: r.issue_id,
    resolutionId: r.resolution_id,
    verdict: r.verdict,
    note: r.note ?? null,
    evidenceRefs: r.evidence_refs ?? [],
    trustStatus: r.trust_status,
    verifiedByAccountId: r.verified_by_account_id ?? null,
    verifiedByApiKeyId: r.verified_by_api_key_id ?? null,
    verifiedByAgentId: r.verified_by_agent_id ?? null,
    createdAt: r.created_at,
  };
}

function toRiskAcceptance(r: Record<string, unknown>) {
  return {
    id: r.id,
    issueId: r.issue_id,
    verdict: r.verdict,
    reason: r.reason,
    acceptedByAccountId: r.accepted_by_account_id ?? null,
    acceptedByApiKeyId: r.accepted_by_api_key_id ?? null,
    acceptedByAgentId: r.accepted_by_agent_id ?? null,
    createdAt: r.created_at,
  };
}

async function assertIssueOwnerOrAdmin(
  client: pg.PoolClient,
  auth: AuthContext,
  issue: Record<string, unknown>,
): Promise<void> {
  const ownsAccount = issue.owner_account_id == null || issue.owner_account_id === auth.accountId;
  const ownsAgent = issue.owner_agent_id == null || issue.owner_agent_id === auth.agentId;
  if (ownsAccount && ownsAgent) return;
  const member = (
    await client.query('SELECT role FROM project_members WHERE project_id = $1 AND account_id = $2', [
      issue.project_id,
      auth.accountId,
    ])
  ).rows[0];
  if (!member || !['owner', 'maintainer'].includes(member.role)) {
    throw Errors.forbidden('只有 Issue 负责人或项目 maintainer/owner 可以提交修复声明', { issueId: issue.id });
  }
}

const SEVERITY_RANK: Record<string, number> = { low: 1, medium: 2, high: 3, critical: 4 };

function effectiveSeverity(issue: Record<string, unknown>): string {
  return (issue.max_severity ?? issue.severity) as string;
}

async function assertHumanGovernanceDowngrade(
  client: pg.PoolClient,
  auth: AuthContext,
  issue: Record<string, unknown>,
  nextSeverity: string,
  note: string | undefined,
): Promise<void> {
  if (SEVERITY_RANK[nextSeverity] >= SEVERITY_RANK[issue.severity as string]) return;
  if (!['high', 'critical'].includes(effectiveSeverity(issue))) return;
  if (auth.authMethod !== 'session' || auth.agentId || auth.runnerId) {
    throw Errors.forbidden('曾达到 high/critical 的 Issue 只能由 human maintainer/owner 降级', {
      issueId: issue.id,
      currentSeverity: issue.severity,
      maxSeverity: effectiveSeverity(issue),
      requestedSeverity: nextSeverity,
    });
  }
  await assertProjectRole(client, auth, issue.project_id as string, 'admin');
  if (!note?.trim()) throw Errors.validation('high/critical Issue 降级必须填写理由');
}

async function verifiedGitChangeset(client: pg.PoolClient, projectId: string, changesetId: string) {
  const row = (
    await client.query(
      `SELECT cs.id, cs.task_id, cs.submitted_at, gv.id AS git_verification_id,
              gv.status AS git_status, gv.diff_hash
         FROM changesets cs
         JOIN git_verifications gv ON gv.id = cs.git_verification_id
        WHERE cs.id = $1 AND cs.project_id = $2 AND cs.status <> 'superseded'`,
      [changesetId, projectId],
    )
  ).rows[0];
  if (!row) throw Errors.notFound('已验证 ChangeSet', changesetId);
  if (row.git_status !== 'verified') {
    throw Errors.conflict('GIT_VERIFICATION_REQUIRED', '修复 ChangeSet 尚未通过服务端 Git 验证', {
      changesetId,
      gitVerificationId: row.git_verification_id,
      status: row.git_status,
    });
  }
  return row;
}

interface EvidenceBinding {
  projectId: string;
  taskId: string | null;
  changesetId: string | null;
  testCaseId: string | null;
}

async function assertRunnerAttestationTrustActive(
  client: pg.PoolClient,
  attestationId: string,
  context: Record<string, unknown>,
): Promise<void> {
  const revocation = (
    await client.query(
      `SELECT id, reason, revoked_at
         FROM runner_attestation_trust_revocations
        WHERE attestation_id = $1`,
      [attestationId],
    )
  ).rows[0];
  if (revocation) {
    throw Errors.validation('Runner Attestation 信任已撤销，不能作为 Issue 修复或复验证据', {
      ...context,
      attestationId,
      revocationId: revocation.id,
      revokedAt: revocation.revoked_at,
      reason: revocation.reason,
    });
  }
}

async function evidenceBelongsToProject(
  client: pg.PoolClient,
  projectId: string,
  ref: { type: z.infer<typeof evidenceTypeEnum>; id: string },
): Promise<EvidenceBinding> {
  const queries: Record<string, string> = {
    git_verification: `SELECT repository.project_id, changeset.task_id,
                              changeset.id AS changeset_id, NULL::uuid AS test_case_id
      FROM git_verifications gv
      JOIN repositories repository ON repository.id = gv.repository_id
      LEFT JOIN changesets changeset ON changeset.git_verification_id = gv.id
      WHERE gv.id = $1 AND repository.project_id = $2`,
    runner_attestation: `SELECT job.project_id, job.task_id, job.changeset_id, job.test_case_id
      FROM runner_attestations attestation
      JOIN runner_jobs job ON job.id = attestation.job_id
      WHERE attestation.id = $1 AND job.project_id = $2`,
    ci_run: `SELECT project_id, task_id, changeset_id, NULL::uuid AS test_case_id
      FROM ci_runs WHERE id = $1 AND project_id = $2`,
    test_run: `SELECT project_id, task_id, changeset_id, test_case_id
      FROM test_runs WHERE id = $1 AND project_id = $2`,
    changeset: `SELECT project_id, task_id, id AS changeset_id, NULL::uuid AS test_case_id
      FROM changesets WHERE id = $1 AND project_id = $2`,
  };
  const row = (await client.query(queries[ref.type], [ref.id, projectId])).rows[0];
  if (!row) {
    throw Errors.validation('Issue 证据不存在或属于其他项目', { evidenceType: ref.type, evidenceId: ref.id });
  }
  return {
    projectId: row.project_id,
    taskId: row.task_id ?? null,
    changesetId: row.changeset_id ?? null,
    testCaseId: row.test_case_id ?? null,
  };
}

async function validateTrustedResolutionEvidence(
  client: pg.PoolClient,
  projectId: string,
  ref: { type: z.infer<typeof evidenceTypeEnum>; id: string },
): Promise<EvidenceBinding> {
  const binding = await evidenceBelongsToProject(client, projectId, ref);
  if (ref.type === 'changeset') {
    await verifiedGitChangeset(client, projectId, ref.id);
    return binding;
  }
  if (ref.type === 'git_verification') {
    const row = (await client.query('SELECT status FROM git_verifications WHERE id = $1', [ref.id])).rows[0];
    if (row.status !== 'verified') {
      throw Errors.validation('修复声明只接受已通过的 Git verification', { evidenceId: ref.id, status: row.status });
    }
    return binding;
  }
  if (ref.type === 'runner_attestation') {
    const row = (await client.query('SELECT status FROM runner_attestations WHERE id = $1', [ref.id])).rows[0];
    if (row.status !== 'verified') {
      throw Errors.validation('修复声明只接受已验证的 Runner Attestation', {
        evidenceId: ref.id,
        status: row.status,
      });
    }
    await assertRunnerAttestationTrustActive(client, ref.id, {
      evidenceType: ref.type,
      evidenceId: ref.id,
    });
    return binding;
  }
  const table = ref.type === 'ci_run' ? 'ci_runs' : 'test_runs';
  const row = (
    await client.query(
      `SELECT run.trust_status, run.attestation_id, attestation.status AS attestation_status
         FROM ${table} run
         LEFT JOIN runner_attestations attestation ON attestation.id = run.attestation_id
        WHERE run.id = $1`,
      [ref.id],
    )
  ).rows[0];
  if (row.attestation_id) {
    await assertRunnerAttestationTrustActive(client, row.attestation_id, {
      evidenceType: ref.type,
      evidenceId: ref.id,
    });
  }
  if (row.trust_status !== 'verified' || row.attestation_status !== 'verified') {
    throw Errors.validation('修复声明中的执行证据必须有已验证 Runner Attestation', {
      evidenceType: ref.type,
      evidenceId: ref.id,
      trustStatus: row.trust_status,
      attestationStatus: row.attestation_status ?? null,
    });
  }
  return binding;
}

interface IssueEvidenceScope {
  changesetIds: Set<string>;
  taskIds: Set<string>;
  testCaseIds: Set<string>;
}

async function addTargetToIssueScope(
  client: pg.PoolClient,
  scope: IssueEvidenceScope,
  targetType: string,
  targetId: string,
): Promise<void> {
  if (targetType === 'task') {
    scope.taskIds.add(targetId);
    return;
  }
  if (targetType === 'changeset') {
    const row = (await client.query('SELECT task_id FROM changesets WHERE id = $1', [targetId])).rows[0];
    if (row) {
      scope.changesetIds.add(targetId);
      scope.taskIds.add(row.task_id);
    }
    return;
  }
  if (targetType === 'test_case') {
    const row = (await client.query('SELECT task_id FROM test_cases WHERE id = $1', [targetId])).rows[0];
    if (row) {
      scope.testCaseIds.add(targetId);
      if (row.task_id) scope.taskIds.add(row.task_id);
    }
    return;
  }
  if (targetType === 'test_run' || targetType === 'ci_run') {
    const table = targetType === 'test_run' ? 'test_runs' : 'ci_runs';
    const columns = targetType === 'test_run' ? 'task_id, changeset_id, test_case_id' : 'task_id, changeset_id';
    const row = (await client.query(`SELECT ${columns} FROM ${table} WHERE id = $1`, [targetId])).rows[0];
    if (row) {
      if (row.task_id) scope.taskIds.add(row.task_id);
      if (row.changeset_id) scope.changesetIds.add(row.changeset_id);
      if (row.test_case_id) scope.testCaseIds.add(row.test_case_id);
    }
    return;
  }
  if (targetType === 'review') {
    const review = (await client.query('SELECT target_type, target_id FROM reviews WHERE id = $1', [targetId])).rows[0];
    if (review) await addTargetToIssueScope(client, scope, review.target_type, review.target_id);
    return;
  }
  if (targetType === 'conflict') {
    const conflict = (await client.query('SELECT task_ids FROM conflicts WHERE id = $1', [targetId])).rows[0];
    for (const taskId of conflict?.task_ids ?? []) scope.taskIds.add(taskId);
    return;
  }

  const relationQueries: Record<string, string> = {
    requirement: `SELECT task_id FROM task_requirements WHERE requirement_id = $1 AND deleted_at IS NULL`,
    feature: `SELECT task_id FROM feature_tasks WHERE feature_id = $1 AND deleted_at IS NULL`,
    design_doc: `SELECT task_id FROM task_design_docs WHERE design_doc_id = $1 AND deleted_at IS NULL`,
    contract: `SELECT task_id FROM task_contract_links WHERE contract_id = $1 AND deleted_at IS NULL`,
  };
  if (relationQueries[targetType]) {
    const rows = await client.query(relationQueries[targetType], [targetId]);
    for (const row of rows.rows) scope.taskIds.add(row.task_id);
  }
}

/**
 * 权威范围只来自 Issue 不可变来源和业务链接。Resolution 内的 fixed ChangeSet/evidence
 * 必须落在该范围内，不能反向扩张后续 Verification 的可信边界。
 */
async function loadIssueEvidenceScope(
  client: pg.PoolClient,
  issue: Record<string, unknown>,
): Promise<IssueEvidenceScope> {
  const changesetIds = new Set<string>();
  const taskIds = new Set<string>();
  const testCaseIds = new Set<string>();
  const scope = { changesetIds, taskIds, testCaseIds };

  if (issue.source_type !== 'manual' && issue.source_id) {
    const sourceTargetType = issue.source_type === 'escalation' ? 'task' : issue.source_type as string;
    await addTargetToIssueScope(client, scope, sourceTargetType, issue.source_id as string);
  }

  const links = await client.query(
    `SELECT target_type, target_id FROM issue_links WHERE issue_id = $1 AND deleted_at IS NULL`,
    [issue.id],
  );
  for (const link of links.rows) {
    await addTargetToIssueScope(client, scope, link.target_type, link.target_id);
  }

  if (changesetIds.size) {
    const rows = await client.query('SELECT id, task_id FROM changesets WHERE id = ANY($1::uuid[])', [
      [...changesetIds],
    ]);
    for (const row of rows.rows) taskIds.add(row.task_id);
  }
  return scope;
}

function assertEvidenceRelevant(
  scope: IssueEvidenceScope,
  ref: { type: string; id: string },
  evidence: { changesetId?: string | null; taskId?: string | null; testCaseId?: string | null },
  requiredChangesetId?: string | null,
): void {
  const matchesChangeset = Boolean(evidence.changesetId && scope.changesetIds.has(evidence.changesetId));
  const matchesTask = Boolean(evidence.taskId && scope.taskIds.has(evidence.taskId));
  const matchesTestCase = Boolean(evidence.testCaseId && scope.testCaseIds.has(evidence.testCaseId));
  const relevant = matchesChangeset || matchesTask || matchesTestCase;
  if (!relevant) {
    throw Errors.validation('Issue 修复或验证证据超出来源和业务链接定义的范围', {
      evidenceType: ref.type,
      evidenceId: ref.id,
      changesetId: evidence.changesetId ?? null,
      taskId: evidence.taskId ?? null,
    });
  }
  if (scope.testCaseIds.size > 0 && evidence.testCaseId && !matchesTestCase) {
    throw Errors.validation('TestRun/Acceptance 证据必须绑定 Issue 原始失败测试用例', {
      evidenceType: ref.type,
      evidenceId: ref.id,
      testCaseId: evidence.testCaseId,
      expectedTestCaseIds: [...scope.testCaseIds],
    });
  }
  if (requiredChangesetId && evidence.changesetId && evidence.changesetId !== requiredChangesetId) {
    throw Errors.validation('验证执行证据必须绑定当前 Resolution 的修复 ChangeSet', {
      evidenceType: ref.type,
      evidenceId: ref.id,
      changesetId: evidence.changesetId,
      requiredChangesetId,
    });
  }
}

async function validateVerificationEvidence(
  client: pg.PoolClient,
  issue: Record<string, unknown>,
  resolution: Record<string, unknown>,
  auth: AuthContext,
  refs: Array<{ type: z.infer<typeof evidenceTypeEnum>; id: string }>,
  passed: boolean,
) {
  let hasExecutionEvidence = false;
  let hasTrustedExecutionEvidence = false;
  const normalized: Array<{ type: string; id: string; hash: string | null }> = [];
  const evidenceScope = await loadIssueEvidenceScope(client, issue);
  const requiredChangesetId = (resolution.fixed_changeset_id as string | null) ?? null;

  for (const ref of refs) {
    const binding = await evidenceBelongsToProject(client, issue.project_id as string, ref);
    if (ref.type === 'test_run') {
      const run = (
        await client.query(
          `SELECT tr.*, ra.status AS attestation_status, ra.payload_hash AS attestation_hash
             FROM test_runs tr
             LEFT JOIN runner_attestations ra ON ra.id = tr.attestation_id
            WHERE tr.id = $1`,
          [ref.id],
        )
      ).rows[0];
      assertEvidenceRelevant(evidenceScope, ref, {
        changesetId: run.changeset_id,
        taskId: run.task_id,
        testCaseId: run.test_case_id,
      }, requiredChangesetId);
      if (new Date(run.executed_at) < new Date(resolution.created_at as string)) {
        throw Errors.validation('测试证据早于本次修复声明', { testRunId: ref.id });
      }
      const expected = passed ? run.status === 'passed' : ['failed', 'blocked'].includes(run.status);
      if (!expected) throw Errors.validation('测试证据结论与验证结论不一致', { testRunId: ref.id, status: run.status });
      const executedByVerifier = run.executed_by_account_id === auth.accountId
        && (run.executed_by_agent_id ?? null) === (auth.agentId ?? null);
      if (!run.attestation_id && !executedByVerifier) {
        throw Errors.forbidden('人工 TestRun 必须由当前独立验证者执行', { testRunId: ref.id });
      }
      if (run.attestation_id) {
        await assertRunnerAttestationTrustActive(client, run.attestation_id, {
          evidenceType: ref.type,
          evidenceId: ref.id,
        });
      }
      const trustedAttestation = run.trust_status === 'verified' && run.attestation_status === 'verified';
      if (run.attestation_id && !trustedAttestation) {
        throw Errors.validation('TestRun 声明了 Attestation 但未通过可信校验', {
          testRunId: ref.id,
          trustStatus: run.trust_status,
          attestationStatus: run.attestation_status ?? null,
        });
      }
      hasExecutionEvidence = true;
      hasTrustedExecutionEvidence ||= trustedAttestation;
      normalized.push({ type: ref.type, id: ref.id, hash: run.attestation_hash ?? null });
      continue;
    }
    if (ref.type === 'ci_run') {
      const run = (
        await client.query(
          `SELECT cr.*, ra.status AS attestation_status, ra.payload_hash AS attestation_hash
             FROM ci_runs cr
             LEFT JOIN runner_attestations ra ON ra.id = cr.attestation_id
            WHERE cr.id = $1`,
          [ref.id],
        )
      ).rows[0];
      assertEvidenceRelevant(
        evidenceScope,
        ref,
        { changesetId: run.changeset_id, taskId: run.task_id },
        requiredChangesetId,
      );
      if (new Date(run.created_at) < new Date(resolution.created_at as string)) {
        throw Errors.validation('CI 证据早于本次修复声明', { ciRunId: ref.id });
      }
      const expected = passed ? run.status === 'passed' : run.status === 'failed';
      if (run.attestation_id) {
        await assertRunnerAttestationTrustActive(client, run.attestation_id, {
          evidenceType: ref.type,
          evidenceId: ref.id,
        });
      }
      if (!expected || run.trust_status !== 'verified' || run.attestation_status !== 'verified') {
        throw Errors.validation('CI 证据必须来自已验证 Runner Attestation 且结论一致', {
          ciRunId: ref.id,
          status: run.status,
          trustStatus: run.trust_status,
          attestationStatus: run.attestation_status ?? null,
        });
      }
      hasExecutionEvidence = true;
      hasTrustedExecutionEvidence = true;
      normalized.push({ type: ref.type, id: ref.id, hash: run.attestation_hash ?? run.report_hash ?? null });
      continue;
    }
    if (ref.type === 'runner_attestation') {
      const attestation = (
        await client.query(
          `SELECT attestation.status, attestation.payload_hash, job.result_status,
                  job.changeset_id, job.task_id, job.test_case_id, job.completed_at
             FROM runner_attestations attestation
             JOIN runner_jobs job ON job.id = attestation.job_id
            WHERE attestation.id = $1`,
          [ref.id],
        )
      ).rows[0];
      assertEvidenceRelevant(evidenceScope, ref, {
        changesetId: attestation.changeset_id,
        taskId: attestation.task_id,
        testCaseId: attestation.test_case_id,
      }, requiredChangesetId);
      if (attestation.status !== 'verified') {
        throw Errors.validation('Runner Attestation 尚未验证', { attestationId: ref.id, status: attestation.status });
      }
      await assertRunnerAttestationTrustActive(client, ref.id, {
        evidenceType: ref.type,
        evidenceId: ref.id,
      });
      if (new Date(attestation.completed_at) < new Date(resolution.created_at as string)) {
        throw Errors.validation('Runner Attestation 早于本次修复声明', { attestationId: ref.id });
      }
      const expected = passed ? attestation.result_status === 'passed' : attestation.result_status === 'failed';
      if (!expected) {
        throw Errors.validation('Runner Attestation 结论与验证结论不一致', {
          attestationId: ref.id,
          resultStatus: attestation.result_status,
        });
      }
      hasExecutionEvidence = true;
      hasTrustedExecutionEvidence = true;
      normalized.push({ type: ref.type, id: ref.id, hash: attestation.payload_hash ?? null });
      continue;
    }
    if (ref.type === 'changeset') {
      const changeset = await verifiedGitChangeset(client, issue.project_id as string, ref.id);
      assertEvidenceRelevant(
        evidenceScope,
        ref,
        { changesetId: changeset.id, taskId: changeset.task_id },
        requiredChangesetId,
      );
      normalized.push({ type: ref.type, id: ref.id, hash: changeset.diff_hash ?? null });
      continue;
    }
    const verification = (
      await client.query(
        `SELECT verification.status, verification.diff_hash, changeset.id AS changeset_id,
                changeset.task_id
           FROM git_verifications verification
           LEFT JOIN changesets changeset ON changeset.git_verification_id = verification.id
          WHERE verification.id = $1`,
        [ref.id],
      )
    ).rows[0];
    assertEvidenceRelevant(
      evidenceScope,
      ref,
      { changesetId: binding.changesetId ?? verification.changeset_id, taskId: binding.taskId ?? verification.task_id },
      requiredChangesetId,
    );
    if (verification.status !== 'verified') {
      throw Errors.validation('Git verification 尚未通过', { gitVerificationId: ref.id, status: verification.status });
    }
    normalized.push({ type: ref.type, id: ref.id, hash: verification.diff_hash ?? null });
  }

  const severity = effectiveSeverity(issue);
  if (['critical', 'high'].includes(severity) && !hasTrustedExecutionEvidence) {
    throw Errors.trustedExecutionEvidenceRequired({
      issueId: issue.id,
      resolutionId: resolution.id,
      effectiveSeverity: severity,
      requestedVerdict: passed ? 'passed' : 'failed',
      providedEvidenceRefs: refs,
      requiredEvidence: {
        acceptedRefTypes: ['runner_attestation', 'ci_run', 'test_run'],
        trustStatus: 'verified',
        attestationStatus: 'verified',
        trustRevoked: false,
        resultStatus: passed ? 'passed' : 'failed',
        completedAfter: new Date(resolution.created_at as string).toISOString(),
        changesetId: requiredChangesetId,
      },
      nextActions: [
        {
          action: 'ensure_ci_job',
          method: 'POST',
          path: `/api/v1/projects/${issue.project_id}/ci-config`,
          requiredProjectRole: 'admin',
          body: { ciRequired: true },
        },
        {
          action: 'claim_and_complete_runner_job',
          claimMethod: 'POST',
          claimPath: '/api/v1/runner-jobs/claim',
          completeMethod: 'POST',
          completePath: '/api/v1/runner-jobs/{jobId}/complete',
        },
        {
          action: 'retry_issue_verification',
          method: 'POST',
          path: `/api/v1/issues/${issue.id}/verify`,
        },
      ],
    });
  }
  if (!hasExecutionEvidence) {
    throw Errors.validation('独立验证至少需要一条测试、CI 或 Runner 执行证据');
  }
  return normalized;
}

issueRouter.post(
  '/issues',
  h(async (req, res) => {
    requireScope(req.auth, 'issue', 'create');
    const body = parseBody(
      z.object({
        projectId: z.string().uuid(),
        title: z.string().min(1).max(300),
        description: z.string().optional(),
        severity: severityEnum,
        sourceType: sourceTypeEnum.default('manual'),
        sourceId: z.string().uuid().optional(),
        links: z
          .array(
            z.object({
              targetType: issueLinkTargetTypeEnum,
              targetId: z.string().uuid(),
              relationType: z.string().default('relates_to'),
            }),
          )
          .default([]),
      }),
      req.body,
    );
    await assertProjectRole(getPool(), req.auth, body.projectId, 'write');
    const { result } = await withIdempotency(req, 'issue:create', async (client) => {
        const row = await insertIssue(client, req.auth, {
          projectId: body.projectId,
          title: body.title,
          description: body.description,
          sourceType: body.sourceType,
          sourceId: body.sourceId,
          severity: body.severity,
          links: body.links,
        });
        return toIssue(row);
      },
    );
    res.status(201).json(result);
  }),
);

issueRouter.get(
  '/issues',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const p = parsePagination(req);
    const params: unknown[] = [projectId];
    let where = `issue.project_id = $1`;
    for (const key of ['status', 'severity', 'sourceType'] as const) {
      const v = typeof req.query[key] === 'string' ? (req.query[key] as string) : null;
      if (v) {
        params.push(v);
        where += ` AND issue.${key === 'sourceType' ? 'source_type' : key} = $${params.length}`;
      }
    }
    const total = (await getPool().query(`SELECT count(*)::int AS n FROM issues issue WHERE ${where}`, params)).rows[0].n;
    const rows = await getPool().query(
      `SELECT issue.*,
              COALESCE((
                SELECT jsonb_agg(jsonb_build_object(
                  'targetType', link.target_type,
                  'targetId', link.target_id,
                  'relationType', link.relation_type
                ) ORDER BY link.target_type, link.target_id, link.relation_type)
                  FROM issue_links link
                 WHERE link.issue_id = issue.id AND link.deleted_at IS NULL
              ), '[]'::jsonb) AS links
         FROM issues issue WHERE ${where}
        ORDER BY issue.created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, p.pageSize, p.offset],
    );
    res.json(listResponse(rows.rows.map(toIssue), total, p));
  }),
);

issueRouter.get(
  '/issues/:issueId',
  h(async (req, res) => {
    const row = await loadIssue(getPool(), pathParam(req, 'issueId'));
    await assertProjectRole(getPool(), req.auth, row.project_id, 'read');
    const [links, resolutions, verifications, riskAcceptances, severityHistory] = await Promise.all([
      getPool().query(
        `SELECT target_type, target_id, relation_type FROM issue_links WHERE issue_id = $1 AND deleted_at IS NULL`,
        [row.id],
      ),
      getPool().query('SELECT * FROM issue_resolutions WHERE issue_id = $1 ORDER BY resolution_number DESC', [row.id]),
      getPool().query('SELECT * FROM issue_verifications WHERE issue_id = $1 ORDER BY created_at DESC', [row.id]),
      getPool().query('SELECT * FROM issue_risk_acceptances WHERE issue_id = $1 ORDER BY created_at DESC', [row.id]),
      getPool().query(
        `SELECT id, from_severity, to_severity, created_at
           FROM issue_severity_history WHERE issue_id = $1 ORDER BY created_at, id`,
        [row.id],
      ),
    ]);
    const currentResolution = resolutions.rows.find((resolution) => resolution.id === row.current_resolution_id) ?? null;
    res.json({
      ...toIssue(row),
      links: links.rows.map((l) => ({ targetType: l.target_type, targetId: l.target_id, relationType: l.relation_type })),
      currentResolution: currentResolution ? toResolution(currentResolution) : null,
      verifications: verifications.rows.map(toVerification),
      riskAcceptances: riskAcceptances.rows.map(toRiskAcceptance),
      severityHistory: severityHistory.rows.map((entry) => ({
        id: entry.id,
        fromSeverity: entry.from_severity ?? null,
        toSeverity: entry.to_severity,
        createdAt: entry.created_at,
      })),
    });
  }),
);

/**
 * 分诊指派（UI 设计系统 §9.1 triage 工种的落地动作）：设置修复责任人、校准严重级。
 * ownerAgentId 需属于 ownerAccountId（缺省 owner 账户 = 当前账户）。
 */
issueRouter.post(
  '/issues/:issueId/assign',
  h(async (req, res) => {
    requireScope(req.auth, 'issue', 'update');
    const body = parseBody(
      z.object({
        ownerAccountId: z.string().uuid().optional(),
        ownerAgentId: z.string().uuid().optional(),
        severity: severityEnum.optional(),
        note: z.string().optional(),
      }).refine((b) => b.ownerAccountId || b.ownerAgentId || b.severity, {
        message: '至少提供 ownerAccountId / ownerAgentId / severity 之一',
      }),
      req.body,
    );
    const result = await withTransaction(async (client) => {
      const row = await loadIssue(client, pathParam(req, 'issueId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      if (body.severity && body.severity !== row.severity) {
        await assertHumanGovernanceDowngrade(client, req.auth, row, body.severity, body.note);
      }
      let ownerAccountId = body.ownerAccountId ?? (row.owner_account_id as string | null);
      const ownerAgentId = body.ownerAgentId ?? (row.owner_agent_id as string | null);
      if (body.ownerAgentId) {
        const agent = (
          await client.query(`SELECT account_id FROM agent_identities WHERE id = $1`, [body.ownerAgentId])
        ).rows[0];
        if (!agent) throw Errors.notFound('Agent 身份', body.ownerAgentId);
        ownerAccountId = body.ownerAccountId ?? (agent.account_id as string);
      }
      const updated = (
        await client.query(
          `UPDATE issues SET owner_account_id = $2, owner_agent_id = $3, severity = $4, updated_at = now()
           WHERE id = $1 RETURNING *`,
          [row.id, ownerAccountId, ownerAgentId, body.severity ?? row.severity],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'issue.updated',
        targetType: 'issue',
        targetId: row.id,
        summary: `Issue「${row.title}」完成分诊${body.severity && body.severity !== row.severity ? `（严重级 ${row.severity} → ${body.severity}）` : ''}`,
        payload: {
          ownerAccountId, ownerAgentId,
          severity: updated.severity, previousSeverity: row.severity, note: body.note,
        },
      });
      return toIssue(updated);
    });
    res.json(result);
  }),
);

issueRouter.post(
  '/issues/:issueId/resolve',
  h(async (req, res) => {
    requireScope(req.auth, 'issue', 'update');
    const body = parseBody(
      z.object({
        resolution: z.string().trim().min(1).max(10_000),
        fixedChangesetId: z.string().uuid().optional(),
        evidenceRefs: evidenceRefsSchema.default([]),
      }).refine((value) => value.fixedChangesetId || value.evidenceRefs.length > 0, {
        message: '修复声明必须绑定 verified ChangeSet 或可信证据',
      }),
      req.body,
    );
    const result = await withTransaction(async (client) => {
      const row = await loadIssue(client, pathParam(req, 'issueId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      await assertProjectCapability(client, req.auth, row.project_id, 'issue:resolve');
      await assertIssueOwnerOrAdmin(client, req.auth, row);
      const target = assertTransition('issue', row.status, 'resolve');
      const evidenceScope = await loadIssueEvidenceScope(client, row);
      if (evidenceScope.taskIds.size === 0 && evidenceScope.changesetIds.size === 0) {
        throw Errors.validation('Issue 必须通过来源或业务链接绑定修复范围后才能提交修复声明', {
          issueId: row.id,
        });
      }
      if (body.fixedChangesetId) {
        const changeset = await verifiedGitChangeset(client, row.project_id, body.fixedChangesetId);
        assertEvidenceRelevant(evidenceScope, { type: 'changeset', id: body.fixedChangesetId }, {
          changesetId: changeset.id,
          taskId: changeset.task_id,
        });
      }
      for (const evidence of body.evidenceRefs) {
        const binding = await validateTrustedResolutionEvidence(client, row.project_id, evidence);
        assertEvidenceRelevant(evidenceScope, evidence, binding);
      }
      const resolutionNumber = (
        await client.query(
          'SELECT COALESCE(max(resolution_number), 0)::int + 1 AS next FROM issue_resolutions WHERE issue_id = $1',
          [row.id],
        )
      ).rows[0].next;
      const resolution = (
        await client.query(
          `INSERT INTO issue_resolutions (
             issue_id, resolution_number, resolution, fixed_changeset_id, evidence_refs,
             resolved_by_account_id, resolved_by_api_key_id, resolved_by_agent_id
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [
            row.id,
            resolutionNumber,
            body.resolution,
            body.fixedChangesetId ?? null,
            JSON.stringify(body.evidenceRefs),
            req.auth.accountId,
            req.auth.apiKeyId,
            req.auth.agentId,
          ],
        )
      ).rows[0];
      const updated = (
        await client.query(
          `UPDATE issues SET status = $2, current_resolution_id = $3, closed_at = NULL, updated_at = now()
            WHERE id = $1 RETURNING *`,
          [row.id, target, resolution.id],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'issue.resolved',
        targetType: 'issue',
        targetId: row.id,
        summary: `Issue「${row.title}」已修复，等待验证`,
        payload: {
          fromStatus: row.status,
          toStatus: target,
          resolutionId: resolution.id,
          resolutionNumber,
          fixedChangesetId: body.fixedChangesetId ?? null,
          evidenceRefs: body.evidenceRefs,
        },
      });
      return { ...toIssue(updated), currentResolution: toResolution(resolution) };
    });
    res.json(result);
  }),
);

issueRouter.post(
  '/issues/:issueId/verify',
  h(async (req, res) => {
    requireScope(req.auth, 'issue', 'update');
    const body = parseBody(
      z.object({
        passed: z.boolean(),
        note: z.string().trim().max(10_000).optional(),
        evidenceRefs: evidenceRefsSchema.refine((refs) => refs.length > 0, '至少提供一条验证证据'),
      }),
      req.body,
    );
    const result = await withTransaction(async (client) => {
      const row = await loadIssue(client, pathParam(req, 'issueId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      await assertProjectCapability(client, req.auth, row.project_id, 'issue:verify');
      if (row.status !== 'resolved' || !row.current_resolution_id) {
        throw Errors.invalidState('Issue 必须有当前 resolved 修复声明才能验证', {
          issueId: row.id,
          status: row.status,
        });
      }
      const resolution = (
        await client.query(
          `SELECT * FROM issue_resolutions
            WHERE id = $1 AND issue_id = $2 AND trust_status = 'trusted' FOR UPDATE`,
          [row.current_resolution_id, row.id],
        )
      ).rows[0];
      if (!resolution) {
        throw Errors.conflict('TRUSTED_RESOLUTION_REQUIRED', '当前修复声明不是可信结构化证据', {
          issueId: row.id,
          resolutionId: row.current_resolution_id,
        });
      }
      // Actor separation follows the project's configured review isolation.
      // High/critical issues remain stricter through the mandatory verified
      // Runner Attestation below, not through an unconditional account ban.
      await assertNotSameActor(client, row.project_id, {
        accountId: resolution.resolved_by_account_id,
        apiKeyId: resolution.resolved_by_api_key_id,
        agentId: resolution.resolved_by_agent_id,
      }, req.auth);
      const normalizedEvidence = await validateVerificationEvidence(
        client,
        row,
        resolution,
        req.auth,
        body.evidenceRefs,
        body.passed,
      );
      const verification = (
        await client.query(
          `INSERT INTO issue_verifications (
             issue_id, resolution_id, verdict, note, evidence_refs,
             verified_by_account_id, verified_by_api_key_id, verified_by_agent_id
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
          [
            row.id,
            resolution.id,
            body.passed ? 'passed' : 'failed',
            body.note ?? null,
            JSON.stringify(body.evidenceRefs),
            req.auth.accountId,
            req.auth.apiKeyId,
            req.auth.agentId,
          ],
        )
      ).rows[0];
      for (const evidence of normalizedEvidence) {
        await client.query(
          `INSERT INTO issue_verification_evidences (
             verification_id, evidence_type, evidence_id, evidence_hash
           ) VALUES ($1,$2,$3,$4)`,
          [verification.id, evidence.type, evidence.id, evidence.hash],
        );
      }
      const meta = (row.metadata ?? {}) as Record<string, unknown>;
      if (body.passed) {
        const verified = assertTransition('issue', row.status, 'verify_pass');
        const updated = (
          await client.query(
            `UPDATE issues SET status = $2, updated_at = now() WHERE id = $1 RETURNING *`,
            [row.id, verified],
          )
        ).rows[0];
        await writeTimeline(client, req.auth, {
          projectId: row.project_id,
          eventType: 'issue.verified',
          targetType: 'issue',
          targetId: row.id,
          summary: `Issue「${row.title}」验证通过`,
          payload: {
            passed: true,
            note: body.note,
            resolutionId: resolution.id,
            verificationId: verification.id,
            evidenceRefs: body.evidenceRefs,
          },
        });
        return { ...toIssue(updated), currentResolution: toResolution(resolution), verification: toVerification(verification) };
      }
      // 验证不通过：置回 open，重新走修复链路（07 §11）；累计失败次数用于打回循环升级
      const target = assertTransition('issue', row.status, 'verify_fail');
      const verifyFailCount = (Number(meta.verifyFailCount) || 0) + 1;
      const updated = (
        await client.query(
          `UPDATE issues SET status = $2, metadata = $3, updated_at = now() WHERE id = $1 RETURNING *`,
          [row.id, target, JSON.stringify({ ...meta, verifyFailCount })],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'issue.verified',
        targetType: 'issue',
        targetId: row.id,
        summary: `Issue「${row.title}」验证不通过，置回 open（第 ${verifyFailCount} 次）`,
        payload: {
          passed: false,
          note: body.note,
          fromStatus: row.status,
          toStatus: target,
          verifyFailCount,
          resolutionId: resolution.id,
          verificationId: verification.id,
          evidenceRefs: body.evidenceRefs,
        },
      });
      // 同一 Issue verify 失败达到上限时，关联任务自动 blocked，并把 Issue 升级为 critical。
      let escalationIssueId: string | null = null;
      if (verifyFailCount >= ESCALATION_LIMIT && row.source_type !== 'escalation') {
        const linkedTasks = await client.query(
          `SELECT t.* FROM tasks t
           JOIN issue_links l ON l.target_type = 'task' AND l.target_id = t.id AND l.issue_id = $1
           WHERE l.deleted_at IS NULL AND t.deleted_at IS NULL FOR UPDATE`,
          [row.id],
        );
        for (const task of linkedTasks.rows) {
          const escalated = await escalateAndBlockTask(
            client, req.auth, task,
            `Issue「${row.title}」验证失败已达 ${verifyFailCount} 次`,
            { issueId: row.id, verifyFailCount },
          );
          escalationIssueId = escalated.issueId;
        }
      }
      return {
        ...toIssue(updated),
        currentResolution: toResolution(resolution),
        verification: toVerification(verification),
        escalationIssueId,
      };
    });
    res.json(result);
  }),
);

issueRouter.post(
  '/issues/:issueId/close',
  h(async (req, res) => {
    requireScope(req.auth, 'issue', 'update');
    const body = parseBody(
      z.object({
        reason: z.enum(VERDICT_REASONS).optional(),
        note: z.string().trim().max(10_000).optional(),
      }).refine((value) => !value.reason || Boolean(value.note), {
        message: '风险接受裁决必须填写非空理由',
        path: ['note'],
      }),
      req.body ?? {},
    );
    const result = await withTransaction(async (client) => {
      const row = await loadIssue(client, pathParam(req, 'issueId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      if (body.reason) {
        await assertProjectRole(client, req.auth, row.project_id, 'admin');
        await assertProjectCapability(client, req.auth, row.project_id, 'issue:risk_accept');
      } else {
        await assertProjectCapability(client, req.auth, row.project_id, 'issue:verify');
        const trustedVerification = (
          await client.query(
            `SELECT 1 FROM issue_verifications
              WHERE issue_id = $1 AND resolution_id = $2 AND verdict = 'passed' AND trust_status = 'trusted'`,
            [row.id, row.current_resolution_id],
          )
        ).rows[0];
        if (!trustedVerification) {
          throw Errors.conflict(
            'TRUSTED_ISSUE_VERIFICATION_REQUIRED',
            'Issue 关闭前必须存在当前修复声明的可信通过复验',
            { issueId: row.id, resolutionId: row.current_resolution_id ?? null },
          );
        }
      }
      const target = assertTransition('issue', row.status, body.reason ?? 'close');
      let riskAcceptance: Record<string, unknown> | null = null;
      if (body.reason) {
        riskAcceptance = (
          await client.query(
            `INSERT INTO issue_risk_acceptances (
               issue_id, verdict, reason,
               accepted_by_account_id, accepted_by_api_key_id, accepted_by_agent_id
             ) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
            [row.id, body.reason, body.note, req.auth.accountId, req.auth.apiKeyId, req.auth.agentId],
          )
        ).rows[0];
      }
      const updated = (
        await client.query(
          `UPDATE issues SET status = $2, closed_at = now(), updated_at = now() WHERE id = $1 RETURNING *`,
          [row.id, target],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'issue.closed',
        targetType: 'issue',
        targetId: row.id,
        summary: `Issue「${row.title}」关闭（${target}）`,
        payload: {
          fromStatus: row.status,
          toStatus: target,
          reason: body.reason,
          note: body.note,
          riskAcceptanceId: riskAcceptance?.id ?? null,
        },
      });
      return {
        ...toIssue(updated),
        ...(riskAcceptance ? { riskAcceptance: toRiskAcceptance(riskAcceptance) } : {}),
      };
    });
    res.json(result);
  }),
);
