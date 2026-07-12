import { Router } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool, withTransaction, type Queryable } from '../../database/db.js';
import {
  requireScope, hasScope, assertProjectRole, assertProjectCapability, hasProjectCapability,
  acceptanceAssignmentRole, getReviewIsolation, isSameActor,
  type AuthContext, type ReviewIsolation,
} from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, pathParam } from '../../common/http.js';
import { withIdempotency, writeTimeline } from '../../common/infra.js';
import { performClaim, sweepExpiredLease } from '../task/task.controller.js';
import { evaluateTaskClaimGate, evaluateTaskCompletionGate } from '../task/task-gates.js';
import {
  evaluateFeatureStageEvidenceGate,
  evaluateFeatureStageEntryGate,
  getFeatureStageReviewSummary,
  latestApprovedFeatureStage,
  type FeatureReviewStage,
} from '../review/feature-stage-review.js';
import { DEFAULT_WORK_PROMPTS, WORK_TYPES, WORK_TYPE_LABELS, renderPrompt, type WorkType } from './prompts.js';

export const workQueueRouter = Router();

/**
 * Agent 工作池（UI 设计系统 §9.1，产品决策 D3）：执行工作与产品功能点分层，
 * GET /agent/work-queue 是任务池页面的数据源，POST /agent/work-queue/claim-next
 * 是"给我下一件活"的原子领取——人与 Agent 走同一 API。
 *
 * 派生源（不落表，读时计算）：
 *   analysis   = 尚未提交评审的 Requirement
 *   design     = 等待方案设计/修订的 Feature
 *   dev        = status'ready' 的 TaskContract
 *   review     = 所有 open ReviewRound（按 review_isolation 排除自评）
 *   test       = Task 级测试执行 + Feature 级 verification 阶段收口
 *   acceptance = Feature 级 acceptance 阶段收口 + 批准后的 Task 最终完成
 *   split      = 设计已批且等待拆分 TaskContract 的 Feature
 *   triage     = open 且无主的 Issue
 * 占用：dev 走任务租约；其余走 work_assignments（work_key 唯一活跃 + TTL，读时惰性过期）。
 */

const PRIORITY_WEIGHT: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 };
const READINESS_RANK: Record<string, number> = { ready: 0, blocked: 1, held: 2 };
const WORK_SCOPE_REQUIREMENTS: Record<WorkType, readonly [string, string]> = {
  analysis: ['requirement', 'submit'],
  design: ['design', 'create'],
  dev: ['task', 'claim'],
  review: ['review', 'create'],
  test: ['test_run', 'create'],
  acceptance: ['task', 'complete'],
  split: ['task', 'create'],
  triage: ['issue', 'update'],
};
const WORK_CAPABILITIES: Record<WorkType, string> = {
  analysis: 'requirement:submit',
  design: 'design:create',
  dev: 'task:claim',
  review: 'review:create',
  test: 'test_run:create',
  acceptance: 'task:complete',
  split: 'task:create',
  triage: 'task:update',
};

interface WorkPermission {
  resource: string;
  action: string;
  capability: string;
}

const FEATURE_ANALYSIS_PERMISSION: WorkPermission = {
  resource: 'feature',
  action: 'update',
  capability: 'feature:update',
};

function workPermission(workType: WorkType, targetType?: WorkItem['ref']['type']): WorkPermission {
  if (workType === 'analysis' && targetType === 'feature') return FEATURE_ANALYSIS_PERMISSION;
  const [resource, action] = WORK_SCOPE_REQUIREMENTS[workType];
  return { resource, action, capability: WORK_CAPABILITIES[workType] };
}

interface WorkHolder {
  displayName: string;
  agentName: string | null;
  isMe: boolean;
}

export interface WorkItem {
  workType: WorkType;
  ref: {
    type: 'requirement' | 'feature' | 'design_doc' | 'contract' | 'task' | 'changeset' | 'issue';
    id: string;
    seq: number;
  };
  title: string;
  priority: string | null;
  status: string;
  readiness: 'ready' | 'blocked' | 'held';
  claimableByMe: boolean;
  notClaimableReason?: 'self' | 'blocked' | 'held' | 'forbidden';
  blockedBy?: Array<Record<string, unknown>>;
  holder?: WorkHolder | null;
  holdExpiresAt?: string | null;
  /** 只对当前精确 Principal 返回，供 UI/Skill 完成或释放自己的非 dev 占用。 */
  assignmentId?: string;
  since: unknown;
  /** review/test 附属任务引用（深链/展示）。 */
  task?: { id: string; seq: number; title: string } | null;
  extra?: Record<string, unknown>;
}

function holderOf(auth: AuthContext, row: {
  account_id?: unknown; api_key_id?: unknown; agent_id?: unknown; account_name?: unknown; agent_name?: unknown;
}): WorkHolder {
  const account = (row.account_name as string) ?? '未知账户';
  const agent = (row.agent_name as string | null) ?? null;
  return {
    displayName: agent ? `${account}/${agent}` : account,
    agentName: agent,
    isMe: row.account_id === auth.accountId
      && row.api_key_id === auth.apiKeyId
      && ((row.agent_id as string | null) ?? null) === (auth.agentId ?? null),
  };
}

const REF_READ_RESOURCE: Readonly<Record<WorkItem['ref']['type'], string>> = {
  requirement: 'requirement', feature: 'feature', design_doc: 'design', contract: 'contract',
  task: 'task', changeset: 'changeset', issue: 'issue',
};

/** 工作项标题与目标引用至少受其事实资源 read scope 保护；附属详情再按自身 scope 脱敏。 */
function visibleWorkItem(auth: AuthContext, item: WorkItem): WorkItem | null {
  if (!hasScope(auth, REF_READ_RESOURCE[item.ref.type], 'read')) return null;
  if (item.workType === 'review' && !hasScope(auth, 'review', 'read')) return null;
  let extra = item.extra;
  if (item.workType === 'design' && !hasScope(auth, 'design', 'read') && extra?.designDocs) {
    const { designDocs: _hidden, ...visible } = extra;
    extra = visible;
  }
  if (item.workType === 'test' && !hasScope(auth, 'test_case', 'read') && extra?.pendingCases) {
    const { pendingCases: _hidden, ...visible } = extra;
    extra = visible;
  }
  return extra === item.extra ? item : { ...item, extra };
}

async function canClaimWorkType(
  db: Queryable,
  auth: AuthContext,
  projectId: string,
  workType: WorkType,
): Promise<boolean> {
  if (workType === 'analysis') {
    const permissions = [workPermission('analysis', 'requirement'), workPermission('analysis', 'feature')];
    const allowed = await Promise.all(permissions.map(async (permission) => (
      hasScope(auth, permission.resource, permission.action)
      && await hasProjectCapability(db, auth, projectId, permission.capability)
    )));
    return allowed.some(Boolean);
  }
  const permission = workPermission(workType);
  if (!hasScope(auth, permission.resource, permission.action)) return false;
  if (!(await hasProjectCapability(db, auth, projectId, permission.capability))) return false;
  return workType !== 'acceptance' || Boolean(await acceptanceAssignmentRole(db, auth, projectId));
}

async function canClaimWorkItem(
  db: Queryable,
  auth: AuthContext,
  projectId: string,
  workType: WorkType,
  targetType: WorkItem['ref']['type'],
): Promise<boolean> {
  const permission = workPermission(workType, targetType);
  if (!hasScope(auth, permission.resource, permission.action)) return false;
  if (!(await hasProjectCapability(db, auth, projectId, permission.capability))) return false;
  return workType !== 'acceptance' || Boolean(await acceptanceAssignmentRole(db, auth, projectId));
}

async function claimableWorkTypes(db: Queryable, auth: AuthContext, projectId: string): Promise<WorkType[]> {
  const allowed = await Promise.all(WORK_TYPES.map(async (workType) => ({
    workType,
    allowed: await canClaimWorkType(db, auth, projectId, workType),
  })));
  return allowed.filter((entry) => entry.allowed).map((entry) => entry.workType);
}

async function assertCanClaimWorkType(
  db: Queryable,
  auth: AuthContext,
  projectId: string,
  workType: WorkType,
): Promise<void> {
  if (workType === 'analysis') {
    if (await canClaimWorkType(db, auth, projectId, workType)) return;
    throw Errors.forbidden('当前 Principal 缺少需求或功能点分析能力');
  }
  const permission = workPermission(workType);
  requireScope(auth, permission.resource, permission.action);
  await assertProjectCapability(db, auth, projectId, permission.capability);
  if (workType === 'acceptance' && !(await acceptanceAssignmentRole(db, auth, projectId))) {
    throw Errors.forbidden('只有未绑定 Account reviewer 或绑定的 acceptor/reviewer Agent 可以领取完整验收');
  }
}

async function assertCanClaimWorkItem(
  db: Queryable,
  auth: AuthContext,
  projectId: string,
  workType: WorkType,
  targetType: WorkItem['ref']['type'],
): Promise<void> {
  const permission = workPermission(workType, targetType);
  requireScope(auth, permission.resource, permission.action);
  await assertProjectCapability(db, auth, projectId, permission.capability);
  if (workType === 'acceptance' && !(await acceptanceAssignmentRole(db, auth, projectId))) {
    throw Errors.forbidden('只有未绑定 Account reviewer 或绑定的 acceptor/reviewer Agent 可以领取完整验收');
  }
}

async function loadAssignmentTarget(
  db: Queryable,
  targetType: WorkItem['ref']['type'],
  targetId: string,
): Promise<{ seq: number; title: string; priority: string | null; status: string; since: unknown } | null> {
  const row = (
    await db.query(
      `SELECT COALESCE(requirement.seq, feature.seq, design.version, contract.version,
                       task.seq, changeset.seq, issue.seq) AS seq,
              COALESCE(requirement.title, feature.title, design.title, contract.name,
                       task.title, changeset.diff_summary, issue.title) AS title,
              COALESCE(requirement.priority, task.priority, issue.severity) AS priority,
              COALESCE(requirement.status, feature.status, design.status, contract.status,
                       task.status, changeset.status, issue.status) AS status,
              COALESCE(requirement.updated_at, feature.updated_at, design.updated_at, contract.updated_at,
                       task.updated_at, changeset.submitted_at, issue.updated_at, issue.created_at) AS since
         FROM (SELECT $1::text AS target_type, $2::uuid AS target_id) target
         LEFT JOIN requirements requirement
           ON target.target_type = 'requirement' AND requirement.id = target.target_id AND requirement.deleted_at IS NULL
         LEFT JOIN features feature
           ON target.target_type = 'feature' AND feature.id = target.target_id AND feature.deleted_at IS NULL
         LEFT JOIN design_docs design
           ON target.target_type = 'design_doc' AND design.id = target.target_id AND design.deleted_at IS NULL
         LEFT JOIN contracts contract
           ON target.target_type = 'contract' AND contract.id = target.target_id AND contract.deleted_at IS NULL
         LEFT JOIN tasks task
           ON target.target_type = 'task' AND task.id = target.target_id AND task.deleted_at IS NULL
         LEFT JOIN changesets changeset
           ON target.target_type = 'changeset' AND changeset.id = target.target_id
         LEFT JOIN issues issue
           ON target.target_type = 'issue' AND issue.id = target.target_id`,
      [targetType, targetId],
    )
  ).rows[0];
  return row?.title
    ? {
        seq: row.seq as number,
        title: row.title as string,
        priority: (row.priority as string | null) ?? null,
        status: row.status as string,
        since: row.since,
      }
    : null;
}

function weightOf(item: WorkItem): number {
  return PRIORITY_WEIGHT[item.priority ?? 'medium'] ?? 2;
}

/** 项目级惰性回收：过期任务租约（任务回 ready）+ 过期工作占用（回池）。 */
export async function sweepProject(client: pg.PoolClient, auth: AuthContext, projectId: string): Promise<void> {
  const expiredLeases = await client.query(
    `SELECT l.task_id FROM task_leases l JOIN tasks t ON t.id = l.task_id
     WHERE t.project_id = $1 AND l.status = 'active' AND l.expires_at <= now()`,
    [projectId],
  );
  for (const r of expiredLeases.rows) await sweepExpiredLease(client, auth, r.task_id);
  await client.query(
    `UPDATE work_assignments SET status = 'expired', updated_at = now()
     WHERE project_id = $1 AND status = 'active' AND expires_at <= now()`,
    [projectId],
  );
}

/** 评审轮次和交付证据按 Revision 隔离，避免旧占用阻塞新一轮返工。 */
function workKeyOf(workType: WorkType, targetId: string, revisionId?: string): string {
  return ['review', 'test', 'acceptance'].includes(workType) && revisionId
    ? `${workType}:${targetId}:${revisionId}`
    : `${workType}:${targetId}`;
}

/** 派生全量工作项（含 held），排序：就绪 > 有阻塞 > 进行中，同档按优先级降序、等待时间升序。 */
async function buildQueue(
  db: Queryable,
  auth: AuthContext,
  projectId: string,
  isolation: ReviewIsolation,
): Promise<WorkItem[]> {
  const items: WorkItem[] = [];
  const representedAssignmentIds = new Set<string>();

  // 活跃占用（dev 之外工种的 held 判定）
  const assignments = new Map<string, Record<string, unknown>>(
    (
      await db.query(
        `SELECT wa.*, a.display_name AS account_name, ai.name AS agent_name
         FROM work_assignments wa
         LEFT JOIN accounts a ON a.id = wa.account_id
         LEFT JOIN agent_identities ai ON ai.id = wa.agent_id
         WHERE wa.project_id = $1 AND wa.status = 'active' AND wa.expires_at > now()`,
        [projectId],
      )
    ).rows.map((r) => [r.work_key as string, r]),
  );
  const applyHold = (item: WorkItem, key: string) => {
    const wa = assignments.get(key);
    if (!wa) return;
    representedAssignmentIds.add(wa.id as string);
    item.readiness = 'held';
    item.holder = holderOf(auth, wa);
    if (item.holder.isMe) item.assignmentId = wa.id as string;
    item.holdExpiresAt = wa.expires_at as string;
    item.claimableByMe = false;
    item.notClaimableReason = 'held';
  };

  const appendFeatureStageCloseItems = async (
    workType: 'test' | 'acceptance',
    stage: 'verification' | 'acceptance',
  ) => {
    const features = (
      await db.query(
        `SELECT feature.id, feature.seq, feature.title, feature.status, feature.updated_at
           FROM features feature
          WHERE feature.project_id = $1 AND feature.deleted_at IS NULL
            AND feature.status NOT IN ('done','deprecated')
            AND EXISTS (
              SELECT 1 FROM feature_tasks link
               JOIN tasks task ON task.id = link.task_id AND task.deleted_at IS NULL
               WHERE link.feature_id = feature.id AND link.deleted_at IS NULL
            )
          ORDER BY feature.updated_at`,
        [projectId],
      )
    ).rows;
    const permitted = await canClaimWorkItem(db, auth, projectId, workType, 'feature');
    for (const feature of features) {
      if (await latestApprovedFeatureStage(db, feature.id as string, stage)) continue;
      const openRound = (
        await db.query(
          `SELECT 1 FROM review_rounds
            WHERE target_type = 'feature' AND target_id = $1 AND target_stage = $2 AND status = 'open'
            LIMIT 1`,
          [feature.id, stage],
        )
      ).rows[0];
      if (openRound) continue;

      // 只有前序阶段当前有效时才出现本阶段收口，避免工作池同时铺开未来阶段。
      const entryGate = await evaluateFeatureStageEntryGate(db, feature.id as string, stage);
      if (!entryGate.allowed) continue;
      const evidenceGate = await evaluateFeatureStageEvidenceGate(db, feature.id as string, stage);
      const blockedBy: Array<Record<string, unknown>> = evidenceGate.blockers.map((blocker) => ({
        code: blocker.code,
        message: blocker.message,
        ...(blocker.details ?? {}),
      }));
      const activePriorAssignments = stage === 'verification'
        ? (
            await db.query(
              `SELECT assignment.id, assignment.target_id
                 FROM work_assignments assignment
                 JOIN feature_tasks link ON link.task_id = assignment.target_id AND link.deleted_at IS NULL
                WHERE link.feature_id = $1 AND assignment.project_id = $2
                  AND assignment.work_type = 'test' AND assignment.target_type = 'task'
                  AND assignment.status = 'active' AND assignment.expires_at > now()`,
              [feature.id, projectId],
            )
          ).rows
        : (
            await db.query(
              `SELECT assignment.id, assignment.target_id
                 FROM work_assignments assignment
                WHERE assignment.project_id = $2 AND assignment.target_id = $1
                  AND assignment.work_type = 'test' AND assignment.target_type = 'feature'
                  AND assignment.status = 'active' AND assignment.expires_at > now()`,
              [feature.id, projectId],
            )
          ).rows;
      if (activePriorAssignments.length > 0) {
        blockedBy.push({
          code: 'PRIOR_WORK_ASSIGNMENT_ACTIVE',
          message: stage === 'verification' ? '仍有 Task 测试工作未关闭' : '测试阶段收口工作尚未关闭',
          assignmentIds: activePriorAssignments.map((assignment) => assignment.id),
        });
      }
      const ready = evidenceGate.allowed && activePriorAssignments.length === 0;
      const summary = await getFeatureStageReviewSummary(db, feature.id as string, stage);
      const item: WorkItem = {
        workType,
        ref: { type: 'feature', id: feature.id, seq: feature.seq },
        title: feature.title,
        priority: null,
        status: feature.status,
        readiness: ready ? 'ready' : 'blocked',
        claimableByMe: ready && permitted,
        ...(!ready
          ? { notClaimableReason: 'blocked' as const, blockedBy }
          : !permitted
            ? { notClaimableReason: 'forbidden' as const }
            : {}),
        since: feature.updated_at,
        extra: {
          assignmentKind: stage === 'verification' ? 'verification_stage_close' : 'acceptance_stage_close',
          targetStage: stage,
          gateChecks: evidenceGate.checks,
          effectiveStatus: summary.effectiveStatus,
          isCurrent: summary.isCurrent,
          invalidReason: summary.invalidReason,
        },
      };
      applyHold(item, workKeyOf(workType, feature.id as string));
      items.push(item);
    }
  };

  // ---- analysis：需求内容仍在分析/返工，尚未进入独立评审 ----
  const analysisRows = (
    await db.query(
      `SELECT id, seq, title, priority, status, updated_at FROM requirements
       WHERE project_id = $1 AND deleted_at IS NULL
         AND status IN ('draft','clarifying','changes_requested')
       ORDER BY created_at`,
      [projectId],
    )
  ).rows;
  for (const requirement of analysisRows) {
    const permitted = await canClaimWorkItem(db, auth, projectId, 'analysis', 'requirement');
    const item: WorkItem = {
      workType: 'analysis',
      ref: { type: 'requirement', id: requirement.id, seq: requirement.seq },
      title: requirement.title,
      priority: requirement.priority,
      status: requirement.status,
      readiness: 'ready',
      claimableByMe: permitted,
      ...(!permitted ? { notClaimableReason: 'forbidden' as const } : {}),
      since: requirement.updated_at,
    };
    applyHold(item, workKeyOf('analysis', requirement.id));
    items.push(item);
  }

  // ---- analysis：功能点边界尚未提交，或当前阶段批准已因事实变化失效 ----
  const featureAnalysisRows = (
    await db.query(
      `SELECT feature.id, feature.seq, feature.title, feature.status, feature.updated_at
         FROM features feature
        WHERE feature.project_id = $1 AND feature.deleted_at IS NULL
          AND feature.status NOT IN ('done','deprecated')
          AND NOT EXISTS (
            SELECT 1 FROM review_rounds round
             WHERE round.target_type = 'feature' AND round.target_id = feature.id
               AND round.target_stage = 'feature' AND round.status = 'open'
          )
        ORDER BY feature.created_at`,
      [projectId],
    )
  ).rows;
  const canAnalyzeFeature = await canClaimWorkItem(db, auth, projectId, 'analysis', 'feature');
  for (const feature of featureAnalysisRows) {
    if (await latestApprovedFeatureStage(db, feature.id as string, 'feature')) continue;
    const gate = await evaluateFeatureStageEntryGate(db, feature.id as string, 'feature');
    const blockedBy = gate.blockers.map((blocker) => ({
      code: blocker.code,
      message: blocker.message,
      ...(blocker.details ?? {}),
    }));
    const blocked = !gate.allowed;
    const item: WorkItem = {
      workType: 'analysis',
      ref: { type: 'feature', id: feature.id, seq: feature.seq },
      title: feature.title,
      priority: null,
      status: feature.status,
      readiness: blocked ? 'blocked' : 'ready',
      claimableByMe: !blocked && canAnalyzeFeature,
      ...(blocked
        ? { notClaimableReason: 'blocked' as const, blockedBy }
        : !canAnalyzeFeature
          ? { notClaimableReason: 'forbidden' as const }
          : {}),
      since: feature.updated_at,
    };
    applyHold(item, workKeyOf('analysis', feature.id));
    items.push(item);
  }

  // ---- design：功能点等待新建设计，或设计被打回后等待修订 ----
  const designRows = (
    await db.query(
      `SELECT f.id, f.seq, f.title, f.status, f.updated_at,
              COALESCE(
                jsonb_agg(jsonb_build_object('id', d.id, 'title', d.title, 'status', d.status, 'version', d.version))
                  FILTER (WHERE d.id IS NOT NULL), '[]'::jsonb
              ) AS design_docs
       FROM features f
       LEFT JOIN feature_design_docs fd
         ON fd.feature_id = f.id AND fd.deleted_at IS NULL
       LEFT JOIN design_docs d
         ON d.id = fd.design_doc_id AND d.deleted_at IS NULL AND d.status <> 'deprecated'
       WHERE f.project_id = $1 AND f.deleted_at IS NULL AND f.status IN ('ready_for_design','designing')
       GROUP BY f.id
       ORDER BY f.updated_at`,
      [projectId],
    )
  ).rows;
  for (const feature of designRows) {
    // 方案设计只能承接已通过且证据仍有效的“功能点”阶段，不把状态字段当评审事实。
    if (!(await latestApprovedFeatureStage(db, feature.id as string, 'feature'))) continue;
    const item: WorkItem = {
      workType: 'design',
      ref: { type: 'feature', id: feature.id, seq: feature.seq },
      title: feature.title,
      priority: null,
      status: feature.status,
      readiness: 'ready',
      claimableByMe: true,
      since: feature.updated_at,
      extra: { designDocs: feature.design_docs ?? [] },
    };
    applyHold(item, workKeyOf('design', feature.id));
    items.push(item);
  }

  // ---- dev：ready 任务（就绪/有阻塞） ----
  const readyTasks = (
    await db.query(
      `SELECT id, seq, title, priority, status, updated_at FROM tasks
       WHERE project_id = $1 AND deleted_at IS NULL AND status = 'ready' ORDER BY created_at`,
      [projectId],
    )
  ).rows;
  for (const t of readyTasks) {
    const gate = await evaluateTaskClaimGate(db, t.id as string);
    const blockedBy: Array<Record<string, unknown>> = gate.checks
      .filter((check) => !check.passed)
      .map((check) => ({ code: check.code, ...(check.details ?? {}) }));
    const blocked = blockedBy.length > 0;
    items.push({
      workType: 'dev',
      ref: { type: 'task', id: t.id, seq: t.seq },
      title: t.title,
      priority: t.priority,
      status: t.status,
      readiness: blocked ? 'blocked' : 'ready',
      claimableByMe: !blocked,
      ...(blocked ? { notClaimableReason: 'blocked' as const, blockedBy } : {}),
      since: t.updated_at,
    });
  }

  // ---- dev：持有中（活跃租约，含返工态）----
  const heldTasks = await db.query(
    `SELECT t.id, t.seq, t.title, t.priority, t.status, t.updated_at, l.expires_at,
            l.account_id, l.api_key_id, l.agent_id, a.display_name AS account_name, ai.name AS agent_name
     FROM tasks t
     JOIN task_leases l ON l.task_id = t.id AND l.status = 'active' AND l.expires_at > now()
     LEFT JOIN accounts a ON a.id = l.account_id
     LEFT JOIN agent_identities ai ON ai.id = l.agent_id
     WHERE t.project_id = $1 AND t.deleted_at IS NULL
     ORDER BY l.expires_at`,
    [projectId],
  );
  for (const t of heldTasks.rows) {
    items.push({
      workType: 'dev',
      ref: { type: 'task', id: t.id, seq: t.seq },
      title: t.title,
      priority: t.priority,
      status: t.status,
      readiness: 'held',
      claimableByMe: false,
      notClaimableReason: 'held',
      holder: holderOf(auth, t),
      holdExpiresAt: t.expires_at,
      since: t.updated_at,
    });
  }

  // ---- review：所有阶段的 open ReviewRound；target Revision 是唯一评审事实 ----
  const reviewRows = await db.query(
    `SELECT rr.id AS review_round_id, rr.target_type, rr.target_id, rr.target_stage,
            rr.revision_number, rr.submitted_at,
            rr.submitted_by_account_id, rr.submitted_by_api_key_id, rr.submitted_by_agent_id,
            stage_revision.contributor_principals_json,
            COALESCE(requirement.title, feature.title, design.title, contract.name, task.title, changeset.diff_summary) AS title,
            COALESCE(requirement.seq, feature.seq, task.seq, changeset.seq, rr.revision_number) AS seq,
            COALESCE(requirement.priority, task.priority, delivery_task.priority) AS priority,
            delivery_task.id AS delivery_task_id, delivery_task.seq AS delivery_task_seq,
            delivery_task.title AS delivery_task_title,
            ARRAY(SELECT remediation.issue_id::text
                    FROM review_round_issue_remediations remediation
                   WHERE remediation.review_round_id = rr.id ORDER BY remediation.issue_id) AS remediation_issue_ids,
            (SELECT count(*)::int FROM review_round_issue_remediations remediation
              WHERE remediation.review_round_id = rr.id) AS remediation_issue_count,
            (SELECT count(*)::int FROM commit_records cr WHERE cr.changeset_id = changeset.id) AS commits_count
     FROM review_rounds rr
     LEFT JOIN requirements requirement
       ON rr.target_type = 'requirement' AND requirement.id = rr.target_id AND requirement.deleted_at IS NULL
     LEFT JOIN features feature
       ON rr.target_type = 'feature' AND feature.id = rr.target_id AND feature.deleted_at IS NULL
     LEFT JOIN feature_stage_revisions stage_revision
       ON rr.target_type = 'feature' AND stage_revision.id = rr.revision_id
     LEFT JOIN design_docs design
       ON rr.target_type = 'design_doc' AND design.id = rr.target_id AND design.deleted_at IS NULL
     LEFT JOIN contracts contract
       ON rr.target_type = 'contract' AND contract.id = rr.target_id AND contract.deleted_at IS NULL
     LEFT JOIN tasks task
       ON rr.target_type = 'task' AND task.id = rr.target_id AND task.deleted_at IS NULL
     LEFT JOIN changesets changeset
       ON rr.target_type = 'changeset' AND changeset.id = rr.target_id AND changeset.status <> 'superseded'
     LEFT JOIN tasks delivery_task
       ON delivery_task.id = COALESCE(task.id, changeset.task_id) AND delivery_task.deleted_at IS NULL
     WHERE rr.project_id = $1 AND rr.status = 'open'
       AND COALESCE(requirement.id, feature.id, design.id, contract.id, task.id, changeset.id) IS NOT NULL
     ORDER BY rr.submitted_at`,
    [projectId],
  );
  for (const r of reviewRows.rows) {
    const submittedBySelf = isSameActor(isolation, {
      accountId: r.submitted_by_account_id, apiKeyId: r.submitted_by_api_key_id, agentId: r.submitted_by_agent_id,
    }, auth);
    const contributors = Array.isArray(r.contributor_principals_json)
      ? r.contributor_principals_json as Array<Record<string, unknown>>
      : [];
    const contributorSelf = contributors.some((contributor) => isSameActor(isolation, {
      accountId: contributor.accountId,
      apiKeyId: contributor.apiKeyId,
      agentId: contributor.agentId,
    }, auth));
    const self = submittedBySelf || contributorSelf;
    const item: WorkItem = {
      workType: 'review',
      ref: { type: r.target_type, id: r.target_id, seq: r.seq },
      title: r.title,
      priority: r.priority,
      status: 'open',
      readiness: 'ready',
      claimableByMe: !self,
      ...(self ? { notClaimableReason: 'self' as const } : {}),
      since: r.submitted_at,
      task: r.delivery_task_id
        ? { id: r.delivery_task_id, seq: r.delivery_task_seq, title: r.delivery_task_title }
        : null,
      extra: {
        reviewRoundId: r.review_round_id,
        targetType: r.target_type,
        targetStage: r.target_stage ?? null,
        revisionNumber: r.revision_number,
        remediationIssueIds: r.remediation_issue_ids ?? [],
        remediationIssueCount: r.remediation_issue_count ?? 0,
        ...(r.target_type === 'changeset' ? { commitsCount: r.commits_count } : {}),
      },
    };
    applyHold(item, workKeyOf('review', r.target_id, r.review_round_id));
    if (item.readiness === 'held' && self) item.notClaimableReason = 'self';
    items.push(item);
  }

  // ---- test：开发阶段已批后的测试设计/执行；零用例也必须可领取以创建首批 TestCase ----
  const testRows = await db.query(
    `SELECT t.id, t.seq, t.title, t.priority, t.status, t.updated_at, cs.id AS changeset_id,
            cs.submitted_by_account_id, cs.submitted_by_api_key_id, cs.submitted_by_agent_id,
            ARRAY(SELECT ft.feature_id::text FROM feature_tasks ft
                   WHERE ft.task_id = t.id AND ft.deleted_at IS NULL ORDER BY ft.feature_id) AS feature_ids
     FROM tasks t
     JOIN LATERAL (
       SELECT * FROM changesets c WHERE c.task_id = t.id AND c.status <> 'superseded'
       ORDER BY c.submitted_at DESC LIMIT 1
     ) cs ON true
     WHERE t.project_id = $1 AND t.deleted_at IS NULL
       AND t.status IN ('code_reviewing','testing','passed')
     ORDER BY t.updated_at`,
    [projectId],
  );
  if (testRows.rows.length) {
    const taskIds = testRows.rows.map((r) => r.id as string);
    const csIds = testRows.rows.map((r) => r.changeset_id as string);
    const cases = await db.query(
      `SELECT tc.task_id, tc.id, tc.title FROM test_cases tc
       WHERE tc.task_id = ANY($1::uuid[]) AND tc.is_required AND tc.status = 'active' ORDER BY tc.created_at`,
      [taskIds],
    );
    const latestRuns = await db.query(
      `SELECT DISTINCT ON (tr.test_case_id, tr.changeset_id) tr.test_case_id, tr.changeset_id, tr.status
       FROM test_runs tr WHERE tr.changeset_id = ANY($1::uuid[])
       ORDER BY tr.test_case_id, tr.changeset_id, tr.executed_at DESC, tr.id DESC`,
      [csIds],
    );
    const runStatus = new Map(latestRuns.rows.map((r) => [`${r.test_case_id}:${r.changeset_id}`, r.status as string]));
    for (const r of testRows.rows) {
      const featureIds = (r.feature_ids ?? []) as string[];
      if (featureIds.length === 0) continue;
      const developmentApprovals = await Promise.all(
        featureIds.map((featureId) => latestApprovedFeatureStage(db, featureId, 'development')),
      );
      if (developmentApprovals.some((approval) => !approval)) continue;
      const taskCases = cases.rows.filter((c) => c.task_id === r.id);
      const pending = taskCases
        .filter((c) => runStatus.get(`${c.id}:${r.changeset_id}`) !== 'passed')
        .map((c) => ({ id: c.id, title: c.title }));
      // 零用例时需要一个入口来创建首批 TestCase；已有用例全绿后由 Feature 级收口接棒。
      if (taskCases.length > 0 && pending.length === 0) continue;
      const self = isSameActor(isolation, {
        accountId: r.submitted_by_account_id, apiKeyId: r.submitted_by_api_key_id, agentId: r.submitted_by_agent_id,
      }, auth);
      const item: WorkItem = {
        workType: 'test',
        ref: { type: 'task', id: r.id, seq: r.seq },
        title: r.title,
        priority: r.priority,
        status: r.status,
        readiness: 'ready',
        claimableByMe: !self,
        ...(self ? { notClaimableReason: 'self' as const } : {}),
        since: r.updated_at,
        task: { id: r.id, seq: r.seq, title: r.title },
        extra: {
          assignmentKind: 'task_test',
          changesetId: r.changeset_id,
          featureIds,
          requiredCaseCount: taskCases.length,
          pendingCases: pending,
        },
      };
      applyHold(item, workKeyOf('test', r.id, r.changeset_id));
      if (item.readiness === 'held' && self) item.notClaimableReason = 'self';
      items.push(item);
    }
  }

  // 每个 Feature 只派生一个测试阶段收口工作；其职责是聚合 Task 证据并提交 verification 评审。
  await appendFeatureStageCloseItems('test', 'verification');

  // 每个 Feature 只派生一个完整验收阶段收口；批准前不允许出现 Task 最终完成工作。
  await appendFeatureStageCloseItems('acceptance', 'acceptance');

  // ---- acceptance：Feature acceptance 当前有效批准后，逐 Task 执行最终 complete ----
  const acceptanceRows = (
    await db.query(
      `SELECT t.id, t.seq, t.title, t.priority, t.status, t.updated_at,
              cs.id AS changeset_id, cs.submitted_by_account_id,
              cs.submitted_by_api_key_id, cs.submitted_by_agent_id
       FROM tasks t
       JOIN LATERAL (
         SELECT * FROM changesets c WHERE c.task_id = t.id AND c.status <> 'superseded'
         ORDER BY c.submitted_at DESC LIMIT 1
       ) cs ON true
       WHERE t.project_id = $1 AND t.deleted_at IS NULL AND t.status = 'passed'
       ORDER BY t.updated_at`,
      [projectId],
    )
  ).rows;
  for (const task of acceptanceRows) {
    const featureIds = (
      await db.query(
        `SELECT feature_id FROM feature_tasks
          WHERE task_id = $1 AND deleted_at IS NULL ORDER BY feature_id`,
        [task.id],
      )
    ).rows.map((row) => row.feature_id as string);
    if (featureIds.length === 0) continue;
    const acceptanceApprovals = await Promise.all(
      featureIds.map((featureId) => latestApprovedFeatureStage(db, featureId, 'acceptance')),
    );
    if (acceptanceApprovals.some((approval) => !approval)) continue;
    const gate = await evaluateTaskCompletionGate(db, task.id as string);
    const blockedBy: Array<Record<string, unknown>> = gate.checks
      .filter((check) => !check.passed)
      .map((check) => ({ code: check.code, ...(check.details ?? {}) }));
    const activeStageAssignments = (
      await db.query(
        `SELECT id, target_id FROM work_assignments
          WHERE project_id = $1 AND work_type = 'acceptance' AND target_type = 'feature'
            AND target_id = ANY($2::uuid[]) AND status = 'active' AND expires_at > now()`,
        [projectId, featureIds],
      )
    ).rows;
    if (activeStageAssignments.length > 0) {
      blockedBy.push({
        code: 'PRIOR_WORK_ASSIGNMENT_ACTIVE',
        assignmentIds: activeStageAssignments.map((assignment) => assignment.id),
        featureIds: activeStageAssignments.map((assignment) => assignment.target_id),
      });
    }
    const ready = gate.passed && activeStageAssignments.length === 0;
    const self = isSameActor(isolation, {
      accountId: task.submitted_by_account_id,
      apiKeyId: task.submitted_by_api_key_id,
      agentId: task.submitted_by_agent_id,
    }, auth);
    const item: WorkItem = {
      workType: 'acceptance',
      ref: { type: 'task', id: task.id, seq: task.seq },
      title: task.title,
      priority: task.priority,
      status: task.status,
      readiness: ready ? 'ready' : 'blocked',
      claimableByMe: ready && !self,
      ...(self
        ? { notClaimableReason: 'self' as const }
        : !ready
          ? { notClaimableReason: 'blocked' as const, blockedBy }
          : {}),
      since: task.updated_at,
      task: { id: task.id, seq: task.seq, title: task.title },
      extra: {
        assignmentKind: 'task_complete',
        targetStage: 'acceptance',
        changesetId: task.changeset_id,
        featureIds,
        gateChecks: gate.checks,
        featureApprovals: acceptanceApprovals,
      },
    };
    applyHold(item, workKeyOf('acceptance', task.id, task.changeset_id));
    if (item.readiness === 'held' && self) item.notClaimableReason = 'self';
    items.push(item);
  }

  // ---- split：设计已批 / 拆分中，且没有未完成任务的功能点（含 reopen 回池）----
  const splitRows = await db.query(
    `SELECT f.id, f.seq, f.title, f.status, f.updated_at FROM features f
     WHERE f.project_id = $1 AND f.deleted_at IS NULL AND f.status IN ('design_approved','task_splitting')
       AND NOT EXISTS (
         SELECT 1 FROM feature_tasks ft JOIN tasks t ON t.id = ft.task_id AND t.deleted_at IS NULL
         WHERE ft.feature_id = f.id AND ft.deleted_at IS NULL AND t.status <> 'done')
     ORDER BY f.updated_at`,
    [projectId],
  );
  for (const f of splitRows.rows) {
    const item: WorkItem = {
      workType: 'split',
      ref: { type: 'feature', id: f.id, seq: f.seq },
      title: f.title,
      priority: null,
      status: f.status,
      readiness: 'ready',
      claimableByMe: true,
      since: f.updated_at,
    };
    applyHold(item, workKeyOf('split', f.id));
    items.push(item);
  }

  // ---- triage：open 且无主的 Issue ----
  const triageRows = await db.query(
    `SELECT i.id, i.seq, i.title, i.severity, i.status, i.created_at FROM issues i
     WHERE i.project_id = $1 AND i.status = 'open'
       AND i.owner_account_id IS NULL AND i.owner_agent_id IS NULL
     ORDER BY i.created_at`,
    [projectId],
  );
  for (const i of triageRows.rows) {
    const item: WorkItem = {
      workType: 'triage',
      ref: { type: 'issue', id: i.id, seq: i.seq },
      title: i.title,
      priority: i.severity,
      status: i.status,
      readiness: 'ready',
      claimableByMe: true,
      since: i.created_at,
      extra: { severity: i.severity },
    };
    applyHold(item, workKeyOf('triage', i.id));
    items.push(item);
  }

  // 领域动作完成后派生源通常立即消失（例如 ReviewRound 关闭、测试全绿）。仍要保留
  // 当前 Principal 的 held receipt，才能从 UI/Skill 显式 complete/release，而不是空等 TTL。
  for (const assignment of assignments.values()) {
    if (representedAssignmentIds.has(assignment.id as string)) continue;
    const workType = assignment.work_type as WorkType;
    if (!WORK_TYPES.includes(workType) || workType === 'dev') continue;
    const targetType = assignment.target_type as WorkItem['ref']['type'];
    if (!(targetType in REF_READ_RESOURCE)) continue;
    const target = await loadAssignmentTarget(db, targetType, assignment.target_id as string);
    if (!target) continue;
    const holder = holderOf(auth, assignment);
    const revisionId = workRevisionId(assignment.work_key as string);
    const assignmentKind = workType === 'test'
      ? targetType === 'feature' ? 'verification_stage_close' : 'task_test'
      : workType === 'acceptance'
        ? targetType === 'feature' ? 'acceptance_stage_close' : 'task_complete'
        : null;
    let extra: Record<string, unknown> = { revisionId, ...(assignmentKind ? { assignmentKind } : {}) };
    if (workType === 'review' && revisionId) {
      const round = (
        await db.query(
          `SELECT round.id, round.target_type, round.target_stage, round.revision_number, round.status,
                  ARRAY(SELECT remediation.issue_id::text
                          FROM review_round_issue_remediations remediation
                         WHERE remediation.review_round_id = round.id ORDER BY remediation.issue_id) AS remediation_issue_ids,
                  (SELECT count(*)::int FROM review_round_issue_remediations remediation
                    WHERE remediation.review_round_id = round.id) AS remediation_issue_count
             FROM review_rounds round WHERE round.id = $1`,
          [revisionId],
        )
      ).rows[0];
      if (round) {
        extra = {
          reviewRoundId: round.id,
          targetType: round.target_type,
          targetStage: round.target_stage ?? null,
          revisionNumber: round.revision_number,
          reviewStatus: round.status,
          remediationIssueIds: round.remediation_issue_ids ?? [],
          remediationIssueCount: round.remediation_issue_count ?? 0,
        };
        if (round.target_type === 'feature' && round.target_stage) {
          const summary = await getFeatureStageReviewSummary(
            db,
            assignment.target_id as string,
            round.target_stage as FeatureReviewStage,
          );
          extra = {
            ...extra,
            effectiveStatus: summary.effectiveStatus,
            isCurrent: summary.isCurrent,
            invalidReason: summary.invalidReason,
          };
        }
      }
    } else if ((workType === 'test' || workType === 'acceptance') && targetType === 'feature') {
      const stage: FeatureReviewStage = workType === 'test' ? 'verification' : 'acceptance';
      const summary = await getFeatureStageReviewSummary(db, assignment.target_id as string, stage);
      extra = {
        ...extra,
        targetStage: stage,
        effectiveStatus: summary.effectiveStatus,
        isCurrent: summary.isCurrent,
        invalidReason: summary.invalidReason,
      };
    } else if ((workType === 'test' || workType === 'acceptance') && revisionId) {
      extra = { ...extra, changesetId: revisionId };
    }
    items.push({
      workType,
      ref: { type: targetType, id: assignment.target_id as string, seq: target.seq },
      title: target.title,
      priority: target.priority,
      status: target.status,
      readiness: 'held',
      claimableByMe: false,
      notClaimableReason: 'held',
      holder,
      holdExpiresAt: assignment.expires_at as string,
      ...(holder.isMe ? { assignmentId: assignment.id as string } : {}),
      since: target.since ?? assignment.created_at,
      task: targetType === 'task'
        ? { id: assignment.target_id as string, seq: target.seq, title: target.title }
        : null,
      extra,
    });
  }

  items.sort(
    (a, b) =>
      READINESS_RANK[a.readiness] - READINESS_RANK[b.readiness] ||
      weightOf(b) - weightOf(a) ||
      new Date(a.since as string).getTime() - new Date(b.since as string).getTime(),
  );
  return items;
}

/** 工种提示词：项目自定义模板优先，缺省内置；渲染占位符。 */
async function promptFor(
  db: Queryable,
  projectId: string,
  workType: WorkType,
  vars: Record<string, string | null | undefined>,
): Promise<string> {
  const row = (
    await db.query(`SELECT prompt FROM project_work_prompts WHERE project_id = $1 AND work_type = $2`, [
      projectId, workType,
    ])
  ).rows[0];
  const custom = row?.prompt as string | undefined;
  let prompt = renderPrompt(custom ?? DEFAULT_WORK_PROMPTS[workType], vars);
  if (
    custom
    && (workType === 'test' || workType === 'acceptance')
    && vars.instructions
    && !custom.includes('{{instructions}}')
  ) {
    prompt = `${prompt}\n\n系统强制执行步骤：\n${vars.instructions}`;
  }
  if (workType !== 'dev' && vars.assignmentId) {
    prompt = `${prompt}\n\n工作占用租约：预计执行超过剩余 TTL 时，定期 POST /api/v1/agent/work-queue/assignments/${vars.assignmentId}/heartbeat 续期；已过期的 assignment 不能复活，必须重新领取。`;
  }
  return prompt;
}

const REF_PREFIX: Record<string, string> = {
  requirement: 'REQ', feature: 'FEAT', design_doc: 'DESIGN', contract: 'CONTRACT',
  task: 'TASK', changeset: 'CS', issue: 'ISS',
};
function refLabel(item: WorkItem): string {
  if (item.ref.type === 'design_doc' || item.ref.type === 'contract') {
    return `${REF_PREFIX[item.ref.type]}-v${item.ref.seq}`;
  }
  return `${REF_PREFIX[item.ref.type]}-${item.ref.seq}`;
}

function contextRefFor(item: WorkItem): string {
  if (
    item.workType === 'review'
    && item.ref.type === 'feature'
    && item.extra?.targetStage
    && item.extra?.reviewRoundId
  ) {
    return `/api/v1/review-rounds/${String(item.extra.reviewRoundId)}/feature-stage-context`;
  }
  if (item.task) return `/api/v1/agent/tasks/${item.task.id}/context-package`;
  const resource = {
    requirement: 'requirements', feature: 'features', design_doc: 'design-docs', contract: 'contracts',
    issue: 'issues', task: 'tasks', changeset: 'changesets',
  }[item.ref.type];
  return `/api/v1/${resource}/${item.ref.id}`;
}

function assignmentInstructions(item: WorkItem, assignmentId: string): string | undefined {
  const kind = item.extra?.assignmentKind;
  const receipt = `/api/v1/agent/work-queue/assignments/${assignmentId}/complete`;
  if (kind === 'task_test') {
    const changesetId = String(item.extra?.changesetId ?? '');
    const requiredCount = Number(item.extra?.requiredCaseCount ?? 0);
    const pendingCases = Array.isArray(item.extra?.pendingCases)
      ? (item.extra.pendingCases as Array<{ title?: string }>).map((testCase) => testCase.title).filter(Boolean)
      : [];
    return `1. GET /api/v1/agent/tasks/${item.ref.id}/context-package，确认当前 ChangeSet ${changesetId}、功能点与验收标准；
2. ${requiredCount === 0
      ? `当前没有 required TestCase，先 POST /api/v1/tasks/${item.ref.id}/test-cases 创建覆盖正常、边界和失败路径的用例；`
      : `检查现有 required TestCase，必要时补充缺失场景；`}
3. 对当前 ChangeSet 逐条执行 required TestCase${pendingCases.length > 0 ? `（当前待执行：${pendingCases.join('、')}）` : ''}，并 POST /api/v1/tasks/${item.ref.id}/test-runs 提交真实结果与证据。失败必须保留 Issue，不得用旧 ChangeSet 结果冒充；
4. 本 Principal 至少创建过一条 required TestCase 或提交过一条当前 ChangeSet TestRun，且全部 required 用例最新结果为 passed 后，POST ${receipt}。本工作只负责 Task 测试，不提交 Feature verification 评审。`;
  }
  if (kind === 'verification_stage_close') {
    return `1. GET /api/v1/features/${item.ref.id}/stages/verification/gate 与 /review-summary，核对所有开发工作项均有 required TestCase，且当前 ChangeSet 最新 TestRun 全绿；
2. 聚合测试用例、执行结果、失败整改与证据，不新增“单用例流程节点”；
3. POST /api/v1/features/${item.ref.id}/stages/verification/submit-review 提交唯一的“测试用例”阶段评审，不得自行批准；
4. 评审轮成功创建后 POST ${receipt}。独立 reviewer 会从 review 工作池领取；打回后仍在本 Feature 阶段整改并重提。`;
  }
  if (kind === 'acceptance_stage_close') {
    return `1. GET /api/v1/features/${item.ref.id}/stages/acceptance/gate 与 /review-summary，确认 verification 批准的 effectiveStatus=approved 且 isCurrent=true；
2. 聚合全部开发工作项的 ChangeSet、代码评审、测试、Issue、冲突和完成证据，执行功能点级完整验收；
3. POST /api/v1/features/${item.ref.id}/stages/acceptance/submit-review 提交唯一的“完整验收”阶段评审，不得自行批准；
4. 评审轮成功创建后 POST ${receipt}。打回只在原 Feature acceptance 阶段整改并重提。`;
  }
  if (kind === 'task_complete') {
    const featureIds = Array.isArray(item.extra?.featureIds) ? (item.extra.featureIds as string[]) : [];
    return `1. 逐一 GET ${featureIds.map((id) => `/api/v1/features/${id}/stages/acceptance/review-summary`).join('、')}，确认 effectiveStatus=approved 且 isCurrent=true；
2. 再核对 TASK-${item.ref.seq} 的当前 ChangeSet、测试、代码评审、Issue、冲突与上下文快照均满足完成门；
3. POST /api/v1/tasks/${item.ref.id}/complete 完成开发工作项；
4. 业务命令成功后 POST ${receipt} 关闭本次 Agent 工作占用。`;
  }
  return undefined;
}

interface WorkOutcome {
  passed: boolean;
  details: Record<string, unknown>;
}

function workRevisionId(workKey: string): string | null {
  const parts = workKey.split(':');
  return parts.length >= 3 ? parts.at(-1) ?? null : null;
}

async function featureStageSubmissionOutcome(
  db: Queryable,
  assignment: Record<string, unknown>,
  stage: 'verification' | 'acceptance',
): Promise<WorkOutcome> {
  const row = (
    await db.query(
      `SELECT round.id AS review_round_id, round.status AS review_status,
              revision.id AS revision_id, revision.revision_number,
              (round.submitted_at >= $3
               AND round.submitted_by_account_id = $4
               AND round.submitted_by_api_key_id IS NOT DISTINCT FROM $5::uuid
               AND round.submitted_by_agent_id IS NOT DISTINCT FROM $6::uuid) AS submitted_by_holder
         FROM review_rounds round
         JOIN feature_stage_revisions revision ON revision.id = round.revision_id
        WHERE round.target_type = 'feature' AND round.target_id = $1 AND round.target_stage = $2
        ORDER BY round.round_number DESC LIMIT 1`,
      [
        assignment.target_id,
        stage,
        assignment.created_at,
        assignment.account_id,
        assignment.api_key_id,
        assignment.agent_id,
      ],
    )
  ).rows[0];
  return {
    passed: Boolean(row) && row.submitted_by_holder === true,
    details: {
      stage,
      reviewRoundId: row?.review_round_id ?? null,
      reviewStatus: row?.review_status ?? null,
      revisionId: row?.revision_id ?? null,
      revisionNumber: row?.revision_number ?? null,
      submittedByHolder: row?.submitted_by_holder ?? false,
    },
  };
}

/**
 * Assignment completion is a receipt for a domain action already performed. It never mutates
 * Requirement/Design/Task/Issue state and therefore cannot bypass their workflow commands.
 */
async function evaluateAssignmentOutcome(db: Queryable, assignment: Record<string, unknown>): Promise<WorkOutcome> {
  const workType = assignment.work_type as WorkType;
  const targetId = assignment.target_id as string;
  if (workType === 'analysis') {
    if (assignment.target_type === 'feature') {
      const row = (
        await db.query(
          `SELECT feature.status, round.id AS review_round_id, round.status AS review_status,
                  round.revision_id, round.revision_number,
                  (round.submitted_at >= $2
                   AND round.submitted_by_account_id = $3
                   AND round.submitted_by_api_key_id = $4
                   AND round.submitted_by_agent_id IS NOT DISTINCT FROM $5::uuid) AS submitted_by_holder
             FROM features feature
             LEFT JOIN LATERAL (
               SELECT candidate.* FROM review_rounds candidate
                WHERE candidate.target_type = 'feature' AND candidate.target_id = feature.id
                  AND candidate.target_stage = 'feature'
                ORDER BY candidate.round_number DESC LIMIT 1
             ) round ON true
            WHERE feature.id = $1 AND feature.deleted_at IS NULL`,
          [targetId, assignment.created_at, assignment.account_id, assignment.api_key_id, assignment.agent_id],
        )
      ).rows[0];
      return {
        passed: Boolean(row) && row.submitted_by_holder === true,
        details: {
          status: row?.status ?? null,
          reviewRoundId: row?.review_round_id ?? null,
          reviewStatus: row?.review_status ?? null,
          revisionId: row?.revision_id ?? null,
          revisionNumber: row?.revision_number ?? null,
          submittedByHolder: row?.submitted_by_holder ?? false,
        },
      };
    }
    const row = (
      await db.query(
        `SELECT requirement.status, round.id AS review_round_id, round.status AS review_status,
                round.revision_id, round.revision_number,
                (round.submitted_at >= $2
                 AND round.submitted_by_account_id = $3
                 AND round.submitted_by_api_key_id = $4
                 AND round.submitted_by_agent_id IS NOT DISTINCT FROM $5::uuid) AS submitted_by_holder
           FROM requirements requirement
           LEFT JOIN LATERAL (
             SELECT candidate.* FROM review_rounds candidate
              WHERE candidate.target_type = 'requirement' AND candidate.target_id = requirement.id
              ORDER BY candidate.round_number DESC LIMIT 1
           ) round ON true
          WHERE requirement.id = $1 AND requirement.deleted_at IS NULL`,
        [targetId, assignment.created_at, assignment.account_id, assignment.api_key_id, assignment.agent_id],
      )
    ).rows[0];
    const pending = ['draft', 'clarifying', 'changes_requested'];
    return {
      passed: Boolean(row) && !pending.includes(row.status) && row.submitted_by_holder === true,
      details: {
        status: row?.status ?? null,
        reviewRoundId: row?.review_round_id ?? null,
        reviewStatus: row?.review_status ?? null,
        revisionId: row?.revision_id ?? null,
        revisionNumber: row?.revision_number ?? null,
        submittedByHolder: row?.submitted_by_holder ?? false,
      },
    };
  }
  if (workType === 'design') {
    const row = (
      await db.query(
        `SELECT f.status,
                count(d.id)::int AS design_count,
                count(d.id) FILTER (WHERE d.status IN ('draft','changes_requested','change_pending'))::int AS pending_count,
                count(d.id) FILTER (
                  WHERE latest_round.submitted_at >= $2
                    AND latest_round.submitted_by_account_id = $3
                    AND latest_round.submitted_by_api_key_id = $4
                    AND latest_round.submitted_by_agent_id IS NOT DISTINCT FROM $5::uuid
                )::int AS holder_current_round_count,
                max(CASE WHEN stage_round.submitted_at >= $2
                           AND stage_round.submitted_by_account_id = $3
                           AND stage_round.submitted_by_api_key_id = $4
                           AND stage_round.submitted_by_agent_id IS NOT DISTINCT FROM $5::uuid
                         THEN 1 ELSE 0 END)::int AS holder_stage_round_count
         FROM features f
         LEFT JOIN feature_design_docs fd ON fd.feature_id = f.id AND fd.deleted_at IS NULL
         LEFT JOIN design_docs d ON d.id = fd.design_doc_id AND d.deleted_at IS NULL AND d.status <> 'deprecated'
         LEFT JOIN LATERAL (
           SELECT candidate.* FROM review_rounds candidate
            WHERE candidate.target_type = 'design_doc' AND candidate.target_id = d.id
            ORDER BY candidate.round_number DESC LIMIT 1
         ) latest_round ON true
         LEFT JOIN LATERAL (
           SELECT candidate.* FROM review_rounds candidate
            WHERE candidate.target_type = 'feature' AND candidate.target_id = f.id
              AND candidate.target_stage = 'design'
            ORDER BY candidate.round_number DESC LIMIT 1
         ) stage_round ON true
         WHERE f.id = $1 AND f.deleted_at IS NULL GROUP BY f.id`,
        [targetId, assignment.created_at, assignment.account_id, assignment.api_key_id, assignment.agent_id],
      )
    ).rows[0];
    return {
      passed: Boolean(row) && row.design_count > 0 && row.pending_count === 0
        && row.holder_current_round_count > 0 && row.holder_stage_round_count > 0,
      details: {
        status: row?.status ?? null,
        designCount: row?.design_count ?? 0,
        pendingDesignCount: row?.pending_count ?? 0,
        holderCurrentRoundCount: row?.holder_current_round_count ?? 0,
        holderStageRoundCount: row?.holder_stage_round_count ?? 0,
      },
    };
  }
  if (workType === 'review') {
    const reviewRoundId = workRevisionId(assignment.work_key as string);
    const row = reviewRoundId
      ? (await db.query(`SELECT id, status FROM review_rounds WHERE id = $1`, [reviewRoundId])).rows[0]
      : null;
    return { passed: Boolean(row) && row.status !== 'open', details: { reviewRoundId: row?.id ?? null, status: row?.status ?? null } };
  }
  if (workType === 'test') {
    if (assignment.target_type === 'feature') {
      return featureStageSubmissionOutcome(db, assignment, 'verification');
    }
    const changesetId = workRevisionId(assignment.work_key as string);
    const row = (
      await db.query(
        `SELECT count(*)::int AS required_count,
                count(*) FILTER (WHERE latest.status = 'passed')::int AS passed_count,
                EXISTS (
                  SELECT 1 FROM changesets current_changeset
                   WHERE current_changeset.id = $2 AND current_changeset.task_id = $1
                     AND current_changeset.status <> 'superseded'
                ) AS changeset_current,
                EXISTS (
                  SELECT 1 FROM test_cases contributed_case
                   WHERE contributed_case.task_id = $1
                     AND contributed_case.is_required AND contributed_case.status = 'active'
                     AND contributed_case.created_at >= $3
                     AND contributed_case.created_by_account_id = $4
                     AND contributed_case.created_by_api_key_id IS NOT DISTINCT FROM $5::uuid
                     AND contributed_case.created_by_agent_id IS NOT DISTINCT FROM $6::uuid
                  UNION ALL
                  SELECT 1 FROM test_runs contributed_run
                  JOIN test_cases contributed_case ON contributed_case.id = contributed_run.test_case_id
                   WHERE contributed_run.task_id = $1 AND contributed_run.changeset_id = $2
                     AND contributed_case.is_required AND contributed_case.status = 'active'
                     AND contributed_run.executed_at >= $3
                     AND contributed_run.executed_by_account_id = $4
                     AND contributed_run.executed_by_api_key_id IS NOT DISTINCT FROM $5::uuid
                     AND contributed_run.executed_by_agent_id IS NOT DISTINCT FROM $6::uuid
                ) AS holder_contributed
         FROM test_cases tc
         LEFT JOIN LATERAL (
           SELECT tr.status FROM test_runs tr
           WHERE tr.test_case_id = tc.id AND tr.changeset_id = $2
           ORDER BY tr.executed_at DESC LIMIT 1
         ) latest ON true
         WHERE tc.task_id = $1 AND tc.is_required AND tc.status = 'active'`,
        [
          targetId,
          changesetId,
          assignment.created_at,
          assignment.account_id,
          assignment.api_key_id,
          assignment.agent_id,
        ],
      )
    ).rows[0];
    return {
      passed: Boolean(changesetId) && row.changeset_current === true && row.required_count > 0
        && row.required_count === row.passed_count && row.holder_contributed === true,
      details: {
        changesetId,
        requiredCount: row.required_count,
        passedCount: row.passed_count,
        changesetCurrent: row.changeset_current === true,
        holderContributed: row.holder_contributed === true,
      },
    };
  }
  if (workType === 'acceptance') {
    if (assignment.target_type === 'feature') {
      return featureStageSubmissionOutcome(db, assignment, 'acceptance');
    }
    const row = (await db.query(`SELECT status FROM tasks WHERE id = $1 AND deleted_at IS NULL`, [targetId])).rows[0];
    return { passed: row?.status === 'done', details: { status: row?.status ?? null } };
  }
  if (workType === 'split') {
    const row = (
      await db.query(
        `SELECT count(*)::int AS task_count,
                count(*) FILTER (WHERE t.status IN ('draft','changes_requested'))::int AS pending_count
         FROM feature_tasks ft JOIN tasks t ON t.id = ft.task_id AND t.deleted_at IS NULL
         WHERE ft.feature_id = $1 AND ft.deleted_at IS NULL`,
        [targetId],
      )
    ).rows[0];
    return {
      passed: row.task_count > 0 && row.pending_count === 0,
      details: { taskCount: row.task_count, pendingTaskCount: row.pending_count },
    };
  }
  if (workType === 'triage') {
    const row = (
      await db.query(`SELECT status, owner_account_id, owner_agent_id FROM issues WHERE id = $1`, [targetId])
    ).rows[0];
    return {
      passed: Boolean(row) && (row.status !== 'open' || Boolean(row.owner_account_id || row.owner_agent_id)),
      details: {
        status: row?.status ?? null,
        ownerAccountId: row?.owner_account_id ?? null,
        ownerAgentId: row?.owner_agent_id ?? null,
      },
    };
  }
  return { passed: false, details: { reason: 'dev 使用 Task Lease，不使用 Work Assignment' } };
}

workQueueRouter.get(
  '/agent/work-queue',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    // 惰性回收（租约过期任务自动回池、占用过期自动释放）需要写事务
    await withTransaction((client) => sweepProject(client, req.auth, projectId));

    const isolation = await getReviewIsolation(getPool(), projectId);
    const items = await buildQueue(getPool(), req.auth, projectId, isolation);
    const allowedTypes = new Set(await claimableWorkTypes(getPool(), req.auth, projectId));
    const visibleItems = items.flatMap((item) => {
      const visible = visibleWorkItem(req.auth, item);
      if (!visible) return [];
      if (!allowedTypes.has(visible.workType) && visible.readiness === 'ready' && visible.claimableByMe) {
        return [{ ...visible, claimableByMe: false, notClaimableReason: 'forbidden' as const }];
      }
      return [visible];
    });

    const typesParam = typeof req.query.types === 'string' ? req.query.types.split(',').filter(Boolean) : null;
    const readinessParam = typeof req.query.readiness === 'string' ? req.query.readiness.split(',').filter(Boolean) : null;
    // counts 只统计当前 Key 可读事实，不能通过 tab 数量侧信道泄露其他资源。
    const counts: Record<string, { ready: number; blocked: number; held: number }> = {};
    for (const t of WORK_TYPES) counts[t] = { ready: 0, blocked: 0, held: 0 };
    for (const it of visibleItems) counts[it.workType][it.readiness] += 1;

    const filtered = visibleItems.filter(
      (it) => (!typesParam || typesParam.includes(it.workType)) && (!readinessParam || readinessParam.includes(it.readiness)),
    );
    res.json({ projectId, reviewIsolation: isolation, counts, items: filtered });
  }),
);

workQueueRouter.post(
  '/agent/work-queue/claim-next',
  h(async (req, res) => {
    const body = parseBody(
      z.object({
        projectId: z.string().uuid(),
        workTypes: z.array(z.enum(WORK_TYPES)).min(1).optional(),
        /** 指定工作项（任务池行级"领取这一件"）；缺省按优先级取队首 */
        targetId: z.string().uuid().optional(),
        leaseMinutes: z.number().int().min(1).max(1440).optional(),
        note: z.string().optional(),
      }),
      req.body ?? {},
    );
    await assertProjectRole(getPool(), req.auth, body.projectId, 'write');
    const { result } = await withIdempotency(req, 'work:claim-next', async (client) => {
      await assertProjectRole(client, req.auth, body.projectId, 'write');
      const selectedWorkTypes = body.workTypes ?? await claimableWorkTypes(client, req.auth, body.projectId);
      if (body.workTypes) {
        for (const workType of body.workTypes) {
          await assertCanClaimWorkType(client, req.auth, body.projectId, workType);
        }
      }
      await sweepProject(client, req.auth, body.projectId);
      const isolation = await getReviewIsolation(client, body.projectId);
      const queue = await buildQueue(client, req.auth, body.projectId, isolation);
      const candidates = queue.flatMap((item) => {
        const visible = visibleWorkItem(req.auth, item);
        return visible
          && selectedWorkTypes.includes(visible.workType)
          && visible.readiness === 'ready'
          && visible.claimableByMe
          && (!body.targetId || visible.ref.id === body.targetId)
          ? [visible]
          : [];
      });

      for (const item of candidates) {
        if (!(await canClaimWorkItem(client, req.auth, body.projectId, item.workType, item.ref.type))) continue;
        if (item.workType === 'dev') {
          // SKIP LOCKED：并发 claim-next 各拿各的，锁不到就试下一条
          const locked = (
            await client.query(
              `SELECT * FROM tasks WHERE id = $1 AND deleted_at IS NULL AND status = 'ready' FOR UPDATE SKIP LOCKED`,
              [item.ref.id],
            )
          ).rows[0];
          if (!locked) continue;
          // 派生与加锁之间的窗口兜底：他人租约已生效则跳过
          const lease = await client.query(
            `SELECT 1 FROM task_leases WHERE task_id = $1 AND status = 'active' AND expires_at > now()`,
            [locked.id],
          );
          if (lease.rows.length) continue;
          const gate = await evaluateTaskClaimGate(client, locked.id);
          if (!gate.passed) continue;
          const claim = await performClaim(client, req.auth, locked, body.leaseMinutes ?? 120, body.note);
          const expiresAt = new Date(claim.expiresAt as string | Date).toISOString();
          const prompt = await promptFor(client, body.projectId, 'dev', {
            ref: refLabel(item), title: item.title, targetId: item.ref.id,
            snapshotId: claim.contextSnapshotId as string, expiresAt,
          });
          return {
            workType: 'dev' as const,
            item,
            claim: {
              kind: 'lease' as const,
              leaseId: claim.leaseId,
              contextSnapshotId: claim.contextSnapshotId,
              expiresAt: claim.expiresAt,
            },
            task: claim.task,
            contextRef: `/api/v1/agent/tasks/${item.ref.id}/context-package`,
            prompt,
          };
        }

        // 非 dev 工种：登记轻量占用，唯一活跃索引闭并发（冲突→试下一条）
        const revisionId = item.workType === 'review'
          ? item.extra?.reviewRoundId as string | undefined
          : item.extra?.changesetId as string | undefined;
        const workKey = workKeyOf(item.workType, item.ref.id, revisionId);
        const inserted = (
          await client.query(
            `INSERT INTO work_assignments (project_id, work_type, work_key, target_type, target_id,
               account_id, api_key_id, agent_id, expires_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8, now() + make_interval(mins => $9))
             ON CONFLICT (project_id, work_key) WHERE status = 'active' DO NOTHING
             RETURNING *`,
            [
              body.projectId, item.workType, workKey, item.ref.type, item.ref.id,
              req.auth.accountId, req.auth.apiKeyId, req.auth.agentId, body.leaseMinutes ?? 60,
            ],
          )
        ).rows[0];
        if (!inserted) continue;
        await writeTimeline(client, req.auth, {
          projectId: body.projectId,
          eventType: 'work.claimed',
          targetType: item.ref.type,
          targetId: item.ref.id,
          summary: `领取${WORK_TYPE_LABELS[item.workType]}工作：${refLabel(item)}「${item.title}」`,
          payload: { workType: item.workType, assignmentId: inserted.id, expiresAt: inserted.expires_at },
        });
        const expiresAt = new Date(inserted.expires_at as string | Date).toISOString();
        const vars: Record<string, string | undefined> = {
          ref: refLabel(item), title: item.title, targetId: item.ref.id, expiresAt,
          assignmentId: inserted.id as string,
          targetType: item.ref.type,
          taskId: item.task?.id, taskRef: item.task ? `TASK-${item.task.seq}` : undefined,
          reviewRoundId: item.extra?.reviewRoundId as string | undefined,
          pendingCases: Array.isArray(item.extra?.pendingCases)
            ? (item.extra.pendingCases as Array<{ title: string }>).map((c) => c.title).slice(0, 5).join('、')
            : undefined,
          featureIds: Array.isArray(item.extra?.featureIds)
            ? (item.extra.featureIds as string[]).join(',')
            : undefined,
          assignmentKind: item.extra?.assignmentKind as string | undefined,
          instructions: assignmentInstructions(item, inserted.id as string),
        };
        const contextRef = contextRefFor(item);
        vars.contextRef = contextRef;
        return {
          workType: item.workType,
          item,
          claim: { kind: 'assignment' as const, assignmentId: inserted.id, expiresAt: inserted.expires_at },
          contextRef,
          prompt: await promptFor(client, body.projectId, item.workType, vars),
        };
      }
      throw Errors.notFound('可领取的工作项');
    });
    res.json(result);
  }),
);

/** 确认非开发工作已通过对应领域动作完成；此命令本身不推进任何业务对象状态。 */
workQueueRouter.post(
  '/agent/work-queue/assignments/:assignmentId/complete',
  h(async (req, res) => {
    const { result } = await withIdempotency(req, 'work:complete', async (client) => {
      const row = (
        await client.query(`SELECT * FROM work_assignments WHERE id = $1 FOR UPDATE`, [
          pathParam(req, 'assignmentId'),
        ])
      ).rows[0];
      if (!row) throw Errors.notFound('工作占用', pathParam(req, 'assignmentId'));
      const workType = row.work_type as WorkType;
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      await assertCanClaimWorkItem(
        client, req.auth, row.project_id, workType, row.target_type as WorkItem['ref']['type'],
      );
      if (row.status !== 'active') {
        throw Errors.invalidState(`工作占用当前状态为 ${row.status}，不能完成`, { status: row.status });
      }
      if (
        row.account_id !== req.auth.accountId
        || row.api_key_id !== req.auth.apiKeyId
        || ((row.agent_id as string | null) ?? null) !== (req.auth.agentId ?? null)
      ) {
        throw Errors.forbidden('只有工作占用的精确 Principal 可以确认完成', { assignmentId: row.id as string });
      }
      const outcome = await evaluateAssignmentOutcome(client, row);
      if (!outcome.passed) {
        throw Errors.invalidState('对应领域工作尚未完成', {
          assignmentId: row.id,
          workType,
          targetId: row.target_id,
          outcome: outcome.details,
        });
      }
      const updated = (
        await client.query(
          `UPDATE work_assignments SET status = 'completed', updated_at = now() WHERE id = $1 RETURNING *`,
          [row.id],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'work.completed',
        targetType: row.target_type,
        targetId: row.target_id,
        summary: `完成${WORK_TYPE_LABELS[workType]}工作`,
        payload: { workType, assignmentId: row.id, outcome: outcome.details },
      });
      return {
        id: updated.id,
        status: updated.status,
        workType: updated.work_type,
        targetId: updated.target_id,
        outcome: outcome.details,
      };
    });
    res.json(result);
  }),
);

/** 非开发工作占用心跳：只能延长仍活跃且未过期的原持有人租约，不能复活历史占用。 */
workQueueRouter.post(
  '/agent/work-queue/assignments/:assignmentId/heartbeat',
  h(async (req, res) => {
    const body = parseBody(
      z.object({ leaseMinutes: z.number().int().min(1).max(1440).default(60) }).strict(),
      req.body ?? {},
    );
    // Assignment holder 精确到 API Key；幂等域也必须同样精确，避免轮换后的同身份 Key 重放旧成功快照。
    const { result } = await withIdempotency(req, `work:heartbeat:${req.auth.apiKeyId}`, async (client) => {
      const row = (
        await client.query(`SELECT * FROM work_assignments WHERE id = $1 FOR UPDATE`, [
          pathParam(req, 'assignmentId'),
        ])
      ).rows[0];
      if (!row) throw Errors.notFound('工作占用', pathParam(req, 'assignmentId'));
      const workType = row.work_type as WorkType;
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      await assertCanClaimWorkItem(
        client, req.auth, row.project_id, workType, row.target_type as WorkItem['ref']['type'],
      );
      if (row.status !== 'active') {
        throw Errors.invalidState(`工作占用当前状态为 ${row.status}，不能续期`, { status: row.status });
      }
      if (
        row.account_id !== req.auth.accountId
        || row.api_key_id !== req.auth.apiKeyId
        || ((row.agent_id as string | null) ?? null) !== (req.auth.agentId ?? null)
      ) {
        throw Errors.forbidden('只有工作占用的精确 Principal 可以续期', { assignmentId: row.id as string });
      }
      const renewed = (
        await client.query(
          `UPDATE work_assignments
              SET updated_at = now(), expires_at = now() + make_interval(mins => $2)
            WHERE id = $1 AND status = 'active' AND expires_at > now()
            RETURNING *`,
          [row.id, body.leaseMinutes],
        )
      ).rows[0];
      if (!renewed) throw Errors.workAssignmentLeaseExpired(row.id as string);
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'work.heartbeat',
        targetType: row.target_type,
        targetId: row.target_id,
        summary: `${WORK_TYPE_LABELS[workType]}工作占用已续期`,
        payload: {
          workType,
          assignmentId: row.id,
          leaseMinutes: body.leaseMinutes,
          previousExpiresAt: row.expires_at,
          heartbeatAt: renewed.updated_at,
          expiresAt: renewed.expires_at,
        },
      });
      return {
        id: renewed.id,
        status: renewed.status,
        workType: renewed.work_type,
        targetId: renewed.target_id,
        heartbeatAt: renewed.updated_at,
        expiresAt: renewed.expires_at,
      };
    });
    res.json(result);
  }),
);

/** 释放占用（非 dev 工种；dev 走 /tasks/:id/release）。 */
workQueueRouter.post(
  '/agent/work-queue/assignments/:assignmentId/release',
  h(async (req, res) => {
    const result = await withTransaction(async (client) => {
      const row = (
        await client.query(`SELECT * FROM work_assignments WHERE id = $1 FOR UPDATE`, [
          pathParam(req, 'assignmentId'),
        ])
      ).rows[0];
      if (!row) throw Errors.notFound('工作占用', pathParam(req, 'assignmentId'));
      const workType = row.work_type as WorkType;
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      if (row.status !== 'active') {
        throw Errors.invalidState(`工作占用当前状态为 ${row.status}，无需释放`, { status: row.status });
      }
      const exactHolder = (
        row.account_id !== req.auth.accountId
        || row.api_key_id !== req.auth.apiKeyId
        || ((row.agent_id as string | null) ?? null) !== (req.auth.agentId ?? null)
      ) === false;
      const member = !req.auth.agentId && !req.auth.runnerId
        ? (
            await client.query(
              `SELECT role FROM project_members WHERE project_id = $1 AND account_id = $2`,
              [row.project_id, req.auth.accountId],
            )
          ).rows[0]
        : null;
      const governanceOverride = Boolean(member && ['maintainer', 'owner'].includes(member.role));
      if (!exactHolder && !governanceOverride) {
        throw Errors.forbidden('只有占用者可以释放该工作', { assignmentId: row.id as string });
      }
      const updated = (
        await client.query(
          `UPDATE work_assignments SET status = 'released', updated_at = now() WHERE id = $1 RETURNING *`,
          [row.id],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'work.released',
        targetType: row.target_type,
        targetId: row.target_id,
        summary: `释放${WORK_TYPE_LABELS[row.work_type as WorkType] ?? row.work_type}工作占用`,
        payload: { workType: row.work_type, assignmentId: row.id, governanceOverride },
      });
      return { id: updated.id, status: updated.status, workType: updated.work_type, targetId: updated.target_id };
    });
    res.json(result);
  }),
);
