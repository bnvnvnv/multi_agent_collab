import { Router } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool, withTransaction, type Queryable } from '../../database/db.js';
import {
  requireScope, assertProjectRole, getReviewIsolation, isSameActor,
  type AuthContext, type ReviewIsolation,
} from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, pathParam } from '../../common/http.js';
import { withIdempotency, writeTimeline } from '../../common/infra.js';
import { performClaim, sweepExpiredLease } from '../task/task.controller.js';
import { DEFAULT_WORK_PROMPTS, WORK_TYPES, WORK_TYPE_LABELS, renderPrompt, type WorkType } from './prompts.js';

export const workQueueRouter = Router();

/**
 * 统一任务池（UI 重设计 §9.1，产品决策 D3）：五工种同一队列语义，
 * GET /agent/work-queue 是任务池页面的数据源，POST /agent/work-queue/claim-next
 * 是"给我下一件活"的原子领取——人与 Agent 走同一 API。
 *
 * 派生源（不落表，读时计算）：
 *   dev    = status'ready' 任务（就绪度按硬依赖/critical|high Issue/critical 冲突细分）
 *   review = 任务展示态 code_reviewing 的活跃 ChangeSet（按 review_isolation 排除自评）
 *   test   = code_reviewing/testing 任务中 required 用例尚未全绿的（排除提交者自测）
 *   split  = design_approved/task_splitting 且无未完成任务的功能点（含 reopen 回池）
 *   triage = open 且无主的 Issue
 * 占用：dev 走任务租约；其余走 work_assignments（work_key 唯一活跃 + TTL，读时惰性过期）。
 */

/** 与 task/agent-context 模块同口径的常量。 */
const HARD_DEPENDENCY_TYPES = ['blocks', 'depends_on'];
const PRIORITY_WEIGHT: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 };
const READINESS_RANK: Record<string, number> = { ready: 0, blocked: 1, held: 2 };

interface WorkHolder {
  displayName: string;
  agentName: string | null;
  isMe: boolean;
}

export interface WorkItem {
  workType: WorkType;
  ref: { type: 'task' | 'changeset' | 'feature' | 'issue'; id: string; seq: number };
  title: string;
  priority: string | null;
  status: string;
  readiness: 'ready' | 'blocked' | 'held';
  claimableByMe: boolean;
  notClaimableReason?: 'self' | 'blocked' | 'held';
  blockedBy?: Array<Record<string, unknown>>;
  holder?: WorkHolder | null;
  holdExpiresAt?: string | null;
  since: unknown;
  /** review/test 附属任务引用（深链/展示）。 */
  task?: { id: string; seq: number; title: string } | null;
  extra?: Record<string, unknown>;
}

function holderOf(auth: AuthContext, row: { account_id?: unknown; agent_id?: unknown; account_name?: unknown; agent_name?: unknown }): WorkHolder {
  const account = (row.account_name as string) ?? '未知账户';
  const agent = (row.agent_name as string | null) ?? null;
  return {
    displayName: agent ? `${account}/${agent}` : account,
    agentName: agent,
    isMe: row.account_id === auth.accountId && ((row.agent_id as string | null) ?? null) === (auth.agentId ?? null),
  };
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

/** 非 dev 工种的工作项唯一键；test 纳入 changeset 维度（新变更集的复测是新工作项）。 */
function workKeyOf(workType: WorkType, targetId: string, changesetId?: string): string {
  return workType === 'test' ? `test:${targetId}:${changesetId}` : `${workType}:${targetId}`;
}

/** 派生全量工作项（含 held），排序：就绪 > 有阻塞 > 进行中，同档按优先级降序、等待时间升序。 */
async function buildQueue(
  db: Queryable,
  auth: AuthContext,
  projectId: string,
  isolation: ReviewIsolation,
): Promise<WorkItem[]> {
  const items: WorkItem[] = [];

  // 活跃占用（review/test/split/triage 的 held 判定）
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
    item.readiness = 'held';
    item.holder = holderOf(auth, wa);
    item.holdExpiresAt = wa.expires_at as string;
    item.claimableByMe = false;
    item.notClaimableReason = 'held';
  };

  // ---- dev：ready 任务（就绪/有阻塞） ----
  const readyTasks = (
    await db.query(
      `SELECT id, seq, title, priority, status, updated_at FROM tasks
       WHERE project_id = $1 AND deleted_at IS NULL AND status = 'ready' ORDER BY created_at`,
      [projectId],
    )
  ).rows;
  const readyIds = readyTasks.map((r) => r.id as string);
  const blockersByTask = new Map<string, Array<Record<string, unknown>>>();
  if (readyIds.length) {
    const push = (taskId: string, b: Record<string, unknown>) => {
      if (!blockersByTask.has(taskId)) blockersByTask.set(taskId, []);
      blockersByTask.get(taskId)!.push(b);
    };
    const unmetDeps = await db.query(
      `SELECT d.source_task_id, dt.id, dt.seq, dt.title, dt.status FROM task_dependencies d
       JOIN tasks dt ON dt.id = d.target_task_id AND dt.deleted_at IS NULL
       WHERE d.source_task_id = ANY($1::uuid[]) AND d.relation_type = ANY($2) AND dt.status <> 'done'`,
      [readyIds, HARD_DEPENDENCY_TYPES],
    );
    for (const d of unmetDeps.rows) {
      push(d.source_task_id, { type: 'task', id: d.id, seq: d.seq, title: d.title, status: d.status, reason: '硬依赖未完成' });
    }
    const openIssues = await db.query(
      `SELECT il.target_id AS task_id, i.id, i.seq, i.title, i.severity, i.status FROM issues i
       JOIN issue_links il ON il.issue_id = i.id AND il.deleted_at IS NULL
       WHERE il.target_type = 'task' AND il.target_id = ANY($1::uuid[])
         AND i.severity IN ('critical','high')
         AND i.status NOT IN ('closed','wont_fix','duplicate','invalid')`,
      [readyIds],
    );
    for (const i of openIssues.rows) {
      push(i.task_id, { type: 'issue', id: i.id, seq: i.seq, title: i.title, severity: i.severity, status: i.status, reason: 'critical/high Issue 未了结' });
    }
    const openConflicts = await db.query(
      `SELECT c.id, c.conflict_type, c.severity, c.task_ids FROM conflicts c
       WHERE c.project_id = $1 AND c.status = 'open' AND c.severity = 'critical' AND c.task_ids && $2::uuid[]`,
      [projectId, readyIds],
    );
    for (const c of openConflicts.rows) {
      for (const tid of (c.task_ids as string[]).filter((t) => readyIds.includes(t))) {
        push(tid, { type: 'conflict', id: c.id, conflictType: c.conflict_type, severity: c.severity, reason: 'critical 冲突未解决' });
      }
    }
  }
  for (const t of readyTasks) {
    const blockedBy = blockersByTask.get(t.id as string) ?? [];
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
            l.account_id, l.agent_id, a.display_name AS account_name, ai.name AS agent_name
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

  // ---- review：code_reviewing 任务的活跃 ChangeSet ----
  const reviewRows = await db.query(
    `SELECT cs.id, cs.seq, cs.diff_summary, cs.submitted_at,
            cs.submitted_by_account_id, cs.submitted_by_api_key_id, cs.submitted_by_agent_id,
            t.id AS task_id, t.seq AS task_seq, t.title AS task_title, t.priority AS task_priority,
            (SELECT count(*)::int FROM commit_records cr WHERE cr.changeset_id = cs.id) AS commits_count
     FROM tasks t
     JOIN LATERAL (
       SELECT * FROM changesets c WHERE c.task_id = t.id AND c.status <> 'superseded'
       ORDER BY c.submitted_at DESC LIMIT 1
     ) cs ON true
     WHERE t.project_id = $1 AND t.deleted_at IS NULL AND t.status = 'code_reviewing'
     ORDER BY cs.submitted_at`,
    [projectId],
  );
  for (const r of reviewRows.rows) {
    const self = isSameActor(isolation, {
      accountId: r.submitted_by_account_id, apiKeyId: r.submitted_by_api_key_id, agentId: r.submitted_by_agent_id,
    }, auth);
    const item: WorkItem = {
      workType: 'review',
      ref: { type: 'changeset', id: r.id, seq: r.seq },
      title: r.diff_summary || r.task_title,
      priority: r.task_priority,
      status: 'code_reviewing',
      readiness: 'ready',
      claimableByMe: !self,
      ...(self ? { notClaimableReason: 'self' as const } : {}),
      since: r.submitted_at,
      task: { id: r.task_id, seq: r.task_seq, title: r.task_title },
      extra: { commitsCount: r.commits_count },
    };
    applyHold(item, workKeyOf('review', r.id));
    if (item.readiness === 'held' && self) item.notClaimableReason = 'self';
    items.push(item);
  }

  // ---- test：required 用例未全绿的交付中任务 ----
  const testRows = await db.query(
    `SELECT t.id, t.seq, t.title, t.priority, t.status, t.updated_at, cs.id AS changeset_id,
            cs.submitted_by_account_id, cs.submitted_by_api_key_id, cs.submitted_by_agent_id
     FROM tasks t
     JOIN LATERAL (
       SELECT * FROM changesets c WHERE c.task_id = t.id AND c.status <> 'superseded'
       ORDER BY c.submitted_at DESC LIMIT 1
     ) cs ON true
     WHERE t.project_id = $1 AND t.deleted_at IS NULL AND t.status IN ('code_reviewing','testing')
       AND EXISTS (
         SELECT 1 FROM test_cases tc WHERE tc.task_id = t.id AND tc.is_required AND tc.status = 'active'
           AND COALESCE((SELECT tr.status FROM test_runs tr
                         WHERE tr.test_case_id = tc.id AND tr.changeset_id = cs.id
                         ORDER BY tr.executed_at DESC LIMIT 1), '') <> 'passed')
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
       ORDER BY tr.test_case_id, tr.changeset_id, tr.executed_at DESC`,
      [csIds],
    );
    const runStatus = new Map(latestRuns.rows.map((r) => [`${r.test_case_id}:${r.changeset_id}`, r.status as string]));
    for (const r of testRows.rows) {
      const pending = cases.rows
        .filter((c) => c.task_id === r.id && runStatus.get(`${c.id}:${r.changeset_id}`) !== 'passed')
        .map((c) => ({ id: c.id, title: c.title }));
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
        extra: { changesetId: r.changeset_id, pendingCases: pending },
      };
      applyHold(item, workKeyOf('test', r.id, r.changeset_id));
      if (item.readiness === 'held' && self) item.notClaimableReason = 'self';
      items.push(item);
    }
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
  return renderPrompt((row?.prompt as string) ?? DEFAULT_WORK_PROMPTS[workType], vars);
}

const REF_PREFIX: Record<string, string> = {
  task: 'TASK', changeset: 'CS', feature: 'FEAT', issue: 'ISS',
};
function refLabel(item: WorkItem): string {
  return `${REF_PREFIX[item.ref.type]}-${item.ref.seq}`;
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

    const typesParam = typeof req.query.types === 'string' ? req.query.types.split(',').filter(Boolean) : null;
    const readinessParam = typeof req.query.readiness === 'string' ? req.query.readiness.split(',').filter(Boolean) : null;
    // counts 恒为全量口径（页面 tab 计数），items 按过滤返回
    const counts: Record<string, { ready: number; blocked: number; held: number }> = {};
    for (const t of WORK_TYPES) counts[t] = { ready: 0, blocked: 0, held: 0 };
    for (const it of items) counts[it.workType][it.readiness] += 1;

    const filtered = items.filter(
      (it) => (!typesParam || typesParam.includes(it.workType)) && (!readinessParam || readinessParam.includes(it.readiness)),
    );
    res.json({ projectId, reviewIsolation: isolation, counts, items: filtered });
  }),
);

workQueueRouter.post(
  '/agent/work-queue/claim-next',
  h(async (req, res) => {
    requireScope(req.auth, 'task', 'claim');
    const body = parseBody(
      z.object({
        projectId: z.string().uuid(),
        workTypes: z.array(z.enum(WORK_TYPES)).min(1).default([...WORK_TYPES]),
        /** 指定工作项（任务池行级"领取这一件"）；缺省按优先级取队首 */
        targetId: z.string().uuid().optional(),
        leaseMinutes: z.number().int().min(1).max(1440).optional(),
        note: z.string().optional(),
      }),
      req.body ?? {},
    );
    await assertProjectRole(getPool(), req.auth, body.projectId, 'write');
    const { result } = await withIdempotency(req, 'work:claim-next', async (client) => {
      await sweepProject(client, req.auth, body.projectId);
      const isolation = await getReviewIsolation(client, body.projectId);
      const queue = await buildQueue(client, req.auth, body.projectId, isolation);
      const candidates = queue.filter(
        (it) =>
          body.workTypes.includes(it.workType) && it.readiness === 'ready' && it.claimableByMe &&
          (!body.targetId || it.ref.id === body.targetId),
      );

      for (const item of candidates) {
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
        const workKey = workKeyOf(item.workType, item.ref.id, (item.extra?.changesetId as string) ?? undefined);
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
          taskId: item.task?.id, taskRef: item.task ? `TASK-${item.task.seq}` : undefined,
          pendingCases: Array.isArray(item.extra?.pendingCases)
            ? (item.extra.pendingCases as Array<{ title: string }>).map((c) => c.title).slice(0, 5).join('、')
            : undefined,
        };
        return {
          workType: item.workType,
          item,
          claim: { kind: 'assignment' as const, assignmentId: inserted.id, expiresAt: inserted.expires_at },
          contextRef: item.task
            ? `/api/v1/agent/tasks/${item.task.id}/context-package`
            : `/api/v1/${item.ref.type === 'feature' ? 'features' : 'issues'}/${item.ref.id}`,
          prompt: await promptFor(client, body.projectId, item.workType, vars),
        };
      }
      throw Errors.notFound('可领取的工作项');
    });
    res.json(result);
  }),
);

/** 释放占用（非 dev 工种；dev 走 /tasks/:id/release）。 */
workQueueRouter.post(
  '/agent/work-queue/assignments/:assignmentId/release',
  h(async (req, res) => {
    requireScope(req.auth, 'task', 'update');
    const result = await withTransaction(async (client) => {
      const row = (
        await client.query(`SELECT * FROM work_assignments WHERE id = $1 FOR UPDATE`, [
          pathParam(req, 'assignmentId'),
        ])
      ).rows[0];
      if (!row) throw Errors.notFound('工作占用', pathParam(req, 'assignmentId'));
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      if (row.status !== 'active') {
        throw Errors.invalidState(`工作占用当前状态为 ${row.status}，无需释放`, { status: row.status });
      }
      if (row.account_id !== req.auth.accountId || ((row.agent_id as string | null) ?? null) !== (req.auth.agentId ?? null)) {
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
        payload: { workType: row.work_type, assignmentId: row.id },
      });
      return { id: updated.id, status: updated.status, workType: updated.work_type, targetId: updated.target_id };
    });
    res.json(result);
  }),
);
