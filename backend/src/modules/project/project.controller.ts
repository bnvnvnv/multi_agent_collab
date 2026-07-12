import { Router } from 'express';
import { z } from 'zod';
import { getPool, withTransaction } from '../../database/db.js';
import { requireScope, assertProjectRole } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { withIdempotency, writeTimeline } from '../../common/infra.js';
import { repositoryVerifierConfig } from '../changeset/git-verifier.js';
import { DEFAULT_WORK_PROMPTS, WORK_TYPES } from '../work-queue/prompts.js';
import { reconcileProjectCiPolicy } from '../runner/runner-jobs.js';

export const projectRouter = Router();

projectRouter.post(
  '/projects',
  h(async (req, res) => {
    requireScope(req.auth, 'project', 'create');
    const body = parseBody(
      z.object({ name: z.string().min(1).max(200), description: z.string().optional() }),
      req.body,
    );
    const { result } = await withIdempotency(req, 'project:create', async (client) => {
        const project = (
          await client.query(
            `INSERT INTO projects (name, description, created_by_account_id)
             VALUES ($1,$2,$3) RETURNING id, name, description, status, created_at`,
            [body.name, body.description ?? null, req.auth.accountId],
          )
        ).rows[0];
        await client.query(`INSERT INTO project_members (project_id, account_id, role) VALUES ($1,$2,'owner')`, [
          project.id,
          req.auth.accountId,
        ]);
        await client.query(
          `INSERT INTO api_key_project_scopes (api_key_id, project_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
          [req.auth.apiKeyId, project.id],
        );
        await client.query(`INSERT INTO canvas_views (project_id, name, view_type) VALUES ($1,'default','project')`, [
          project.id,
        ]);
        await writeTimeline(client, req.auth, {
          projectId: project.id,
          eventType: 'project.created',
          targetType: 'project',
          targetId: project.id,
          summary: `创建项目 ${project.name}`,
        });
        return toProject(project);
      },
    );
    res.status(201).json(result);
  }),
);

projectRouter.get(
  '/projects',
  h(async (req, res) => {
    requireScope(req.auth, 'project', 'read');
    const p = parsePagination(req);
    const total = (
      await getPool().query(
        `SELECT count(*)::int AS n FROM projects pr
         JOIN project_members m ON m.project_id = pr.id AND m.account_id = $1
         WHERE pr.id = ANY($2::uuid[])`,
        [req.auth.accountId, req.auth.projectIds],
      )
    ).rows[0].n;
    const rows = await getPool().query(
      `SELECT pr.id, pr.name, pr.description, pr.status, pr.created_at, m.role AS my_role
       FROM projects pr JOIN project_members m ON m.project_id = pr.id AND m.account_id = $1
       WHERE pr.id = ANY($2::uuid[])
       ORDER BY pr.created_at DESC LIMIT $3 OFFSET $4`,
      [req.auth.accountId, req.auth.projectIds, p.pageSize, p.offset],
    );
    res.json(listResponse(rows.rows.map((r) => ({ ...toProject(r), myRole: r.my_role })), total, p));
  }),
);

projectRouter.get(
  '/projects/:projectId/members',
  h(async (req, res) => {
    await assertProjectRole(getPool(), req.auth, pathParam(req, 'projectId'), 'read');
    const p = parsePagination(req);
    const total = (
      await getPool().query('SELECT count(*)::int AS n FROM project_members WHERE project_id = $1', [
        pathParam(req, 'projectId'),
      ])
    ).rows[0].n;
    const rows = await getPool().query(
      `SELECT m.account_id, a.display_name, m.role, m.created_at
       FROM project_members m JOIN accounts a ON a.id = m.account_id
       WHERE m.project_id = $1 ORDER BY m.created_at LIMIT $2 OFFSET $3`,
      [pathParam(req, 'projectId'), p.pageSize, p.offset],
    );
    res.json(
      listResponse(
        rows.rows.map((r) => ({ accountId: r.account_id, displayName: r.display_name, role: r.role, joinedAt: r.created_at })),
        total,
        p,
      ),
    );
  }),
);

projectRouter.post(
  '/projects/:projectId/members',
  h(async (req, res) => {
    await assertProjectRole(getPool(), req.auth, pathParam(req, 'projectId'), 'admin');
    const body = parseBody(
      z.object({
        accountId: z.string().uuid(),
        role: z.enum(['owner', 'maintainer', 'developer', 'reviewer', 'tester', 'viewer']),
      }),
      req.body,
    );
    const account = (
      await getPool().query('SELECT id, display_name FROM accounts WHERE id = $1', [body.accountId])
    ).rows[0];
    if (!account) throw Errors.notFound('账户', body.accountId);
    const row = await withTransaction(async (client) => {
      const inserted = (
        await client.query(
          `INSERT INTO project_members (project_id, account_id, role) VALUES ($1,$2,$3)
           ON CONFLICT (project_id, account_id) DO UPDATE SET role = EXCLUDED.role
           RETURNING account_id, role, created_at`,
          [pathParam(req, 'projectId'), body.accountId, body.role],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: pathParam(req, 'projectId'),
        eventType: 'project.member_added',
        targetType: 'project',
        targetId: pathParam(req, 'projectId'),
        summary: `添加成员 ${account.display_name}（${body.role}）`,
      });
      return inserted;
    });
    res.status(201).json({ accountId: row.account_id, displayName: account.display_name, role: row.role, joinedAt: row.created_at });
  }),
);

projectRouter.delete(
  '/projects/:projectId/members/:accountId',
  h(async (req, res) => {
    await assertProjectRole(getPool(), req.auth, pathParam(req, 'projectId'), 'admin');
    const row = (
      await getPool().query('DELETE FROM project_members WHERE project_id = $1 AND account_id = $2 RETURNING account_id', [
        pathParam(req, 'projectId'),
        pathParam(req, 'accountId'),
      ])
    ).rows[0];
    if (!row) throw Errors.notFound('项目成员', pathParam(req, 'accountId'));
    res.json({ accountId: row.account_id, removed: true });
  }),
);

const projectAgentRoleSchema = z.enum([
  'analyst', 'developer', 'reviewer', 'tester', 'acceptor', 'architect', 'coordinator',
]);

projectRouter.post(
  '/projects/:projectId/agent-roles',
  h(async (req, res) => {
    const projectId = pathParam(req, 'projectId');
    await assertProjectRole(getPool(), req.auth, projectId, 'admin');
    const body = parseBody(z.object({ agentId: z.string().uuid(), role: projectAgentRoleSchema }), req.body);
    const identity = (
      await getPool().query(
        `SELECT ai.id, ai.name
         FROM agent_identities ai
         JOIN project_members pm ON pm.account_id = ai.account_id AND pm.project_id = $1
         WHERE ai.id = $2 AND ai.status = 'active'`,
        [projectId, body.agentId],
      )
    ).rows[0];
    if (!identity) throw Errors.notFound('Agent Identity', body.agentId);
    const row = (
      await getPool().query(
        `INSERT INTO project_agent_roles (project_id, agent_id, role, assigned_by_account_id)
         VALUES ($1,$2,$3,$4)
         ON CONFLICT (project_id, agent_id) DO UPDATE
         SET role = EXCLUDED.role, status = 'active', assigned_by_account_id = EXCLUDED.assigned_by_account_id,
             updated_at = now()
         RETURNING project_id, agent_id, role, status, created_at, updated_at`,
        [projectId, body.agentId, body.role, req.auth.accountId],
      )
    ).rows[0];
    res.status(201).json({
      projectId: row.project_id, agentId: row.agent_id, agentName: identity.name,
      role: row.role, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at,
    });
  }),
);

projectRouter.get(
  '/projects/:projectId/agent-roles',
  h(async (req, res) => {
    const projectId = pathParam(req, 'projectId');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const rows = await getPool().query(
      `SELECT par.project_id, par.agent_id, ai.name AS agent_name, par.role, par.status,
              par.created_at, par.updated_at
       FROM project_agent_roles par JOIN agent_identities ai ON ai.id = par.agent_id
       WHERE par.project_id = $1 ORDER BY ai.name`,
      [projectId],
    );
    res.json({
      items: rows.rows.map((row) => ({
        projectId: row.project_id, agentId: row.agent_id, agentName: row.agent_name,
        role: row.role, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at,
      })),
      total: rows.rows.length,
    });
  }),
);

/** 任务态分组（stats 与驾驶舱健康度条共用口径） */
const TASK_ACTIVE_STATUSES = ['claimed', 'in_progress', 'changeset_submitted', 'ci_running', 'code_reviewing', 'testing'];
const TASK_ATTENTION_STATUSES = ['test_failed', 'review_failed', 'blocked', 'context_stale'];
const ISSUE_OPEN_STATUSES = ['open', 'fixing'];

/**
 * 驾驶舱统计（UI 设计系统 §9.3）：健康度计数 + "需要处理"清单。
 * 清单四类来源统一信封 {kind, severity, since, ...}，按紧急度权重降序、等待时间升序。
 */
projectRouter.get(
  '/projects/:projectId/stats',
  h(async (req, res) => {
    const projectId = pathParam(req, 'projectId');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const pool = getPool();

    const taskCounts = (
      await pool.query(
        `SELECT
           count(*) FILTER (WHERE status = ANY($2))::int AS in_progress,
           count(*) FILTER (WHERE status = 'ready')::int AS claimable,
           count(*) FILTER (WHERE status = ANY($3))::int AS failed_or_blocked,
           count(*) FILTER (WHERE status = 'done' AND updated_at >= now() - interval '7 days')::int AS done_7d
         FROM tasks WHERE project_id = $1 AND deleted_at IS NULL`,
        [projectId, TASK_ACTIVE_STATUSES, TASK_ATTENTION_STATUSES],
      )
    ).rows[0];
    // 需要处理 1/4：等待评审的 ChangeSet。口径 = 任务展示态 code_reviewing 的活跃变更集
    //（changesets.status 本身从不落 code_reviewing——插入即 submitted、评审后 approved/
    //  changes_requested；任务展示态已由推导算好 CI 门与评审 pending，直接以它为准）。
    const reviewRows = (
      await pool.query(
        `SELECT cs.id, cs.seq, cs.diff_summary, cs.submitted_at,
                t.id AS task_id, t.seq AS task_seq, t.title AS task_title
         FROM tasks t
         JOIN LATERAL (
           SELECT * FROM changesets c WHERE c.task_id = t.id AND c.status <> 'superseded'
           ORDER BY c.submitted_at DESC LIMIT 1
         ) cs ON true
         WHERE t.project_id = $1 AND t.deleted_at IS NULL AND t.status = 'code_reviewing'
         ORDER BY cs.submitted_at`,
        [projectId],
      )
    ).rows;
    const pendingReview = reviewRows.length;
    // 需要处理 2/4：open/fixing 的 critical/high Issue（带首个关联任务用于跳转）
    const issueRows = (
      await pool.query(
        `SELECT i.id, i.seq, i.title, i.severity, i.status, i.created_at,
                (SELECT il.target_id FROM issue_links il
                 WHERE il.issue_id = i.id AND il.target_type = 'task' AND il.deleted_at IS NULL
                 ORDER BY il.created_at LIMIT 1) AS task_id
         FROM issues i
         WHERE i.project_id = $1 AND i.status = ANY($2) AND i.severity IN ('critical','high')
         ORDER BY i.created_at`,
        [projectId, ISSUE_OPEN_STATUSES],
      )
    ).rows;
    // 需要处理 3/4：open 冲突（双方任务短编号）
    const conflictRows = (
      await pool.query(
        `SELECT c.id, c.conflict_type, c.severity, c.area_type, c.area_identifier, c.task_ids, c.created_at
         FROM conflicts c WHERE c.project_id = $1 AND c.status = 'open' ORDER BY c.created_at`,
        [projectId],
      )
    ).rows;
    const conflictTaskIds = [...new Set(conflictRows.flatMap((c) => (c.task_ids as string[]) ?? []))];
    const conflictTasks = new Map<string, { seq: number; title: string }>(
      conflictTaskIds.length
        ? (
            await pool.query(`SELECT id, seq, title FROM tasks WHERE id = ANY($1::uuid[])`, [conflictTaskIds])
          ).rows.map((t) => [t.id as string, { seq: t.seq as number, title: t.title as string }])
        : [],
    );
    // 需要处理 4/4：失败/阻塞/上下文过期任务
    const attentionTasks = (
      await pool.query(
        `SELECT id, seq, title, status, updated_at FROM tasks
         WHERE project_id = $1 AND deleted_at IS NULL AND status = ANY($2) ORDER BY updated_at`,
        [projectId, TASK_ATTENTION_STATUSES],
      )
    ).rows;

    const weightOf = (kind: string, severity: string | null, status?: string): number => {
      if (kind === 'conflict') return { critical: 100, high: 80, medium: 60, low: 40 }[severity ?? 'medium'] ?? 60;
      if (kind === 'issue') return severity === 'critical' ? 90 : 70;
      if (kind === 'task') {
        if (status === 'test_failed' || status === 'review_failed') return 65;
        if (status === 'blocked') return 55;
        return 45; // context_stale
      }
      return 50; // review_pending
    };
    const attention = [
      ...reviewRows.map((r) => ({
        kind: 'review_pending' as const, severity: null,
        changesetId: r.id, changesetSeq: r.seq, taskId: r.task_id, taskSeq: r.task_seq,
        title: r.diff_summary || r.task_title, since: r.submitted_at,
      })),
      ...issueRows.map((i) => ({
        kind: 'issue' as const, severity: i.severity as string,
        issueId: i.id, seq: i.seq, title: i.title, status: i.status,
        taskId: i.task_id ?? null, since: i.created_at,
      })),
      ...conflictRows.map((c) => ({
        kind: 'conflict' as const, severity: c.severity as string,
        conflictId: c.id, conflictType: c.conflict_type,
        areaType: c.area_type ?? null, areaIdentifier: c.area_identifier ?? null,
        tasks: ((c.task_ids as string[]) ?? []).map((tid) => ({ taskId: tid, ...(conflictTasks.get(tid) ?? { seq: null, title: null }) })),
        since: c.created_at,
      })),
      ...attentionTasks.map((t) => ({
        kind: 'task' as const, severity: null,
        taskId: t.id, seq: t.seq, title: t.title, status: t.status, since: t.updated_at,
      })),
    ]
      .map((item) => ({ ...item, weight: weightOf(item.kind, item.severity, 'status' in item ? (item as { status?: string }).status : undefined) }))
      .sort((a, b) => b.weight - a.weight || new Date(a.since as string).getTime() - new Date(b.since as string).getTime());

    res.json({
      projectId,
      counts: {
        inProgress: taskCounts.in_progress,
        claimable: taskCounts.claimable,
        pendingReview,
        failedOrBlocked: taskCounts.failed_or_blocked,
        done7d: taskCounts.done_7d,
      },
      attention,
    });
  }),
);

/**
 * 项目设置（UI 设计系统 §9.7，产品决策 D1/D3）：自评隔离粒度 + CI 门 + 每工种提示词模板。
 * workPrompts 值为 null 表示恢复内置默认模板。
 */
projectRouter.get(
  '/projects/:projectId/settings',
  h(async (req, res) => {
    const projectId = pathParam(req, 'projectId');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const project = (
      await getPool().query(`SELECT review_isolation, ci_required FROM projects WHERE id = $1`, [projectId])
    ).rows[0];
    if (!project) throw Errors.notFound('项目', projectId);
    const custom = new Map<string, string>(
      (
        await getPool().query(`SELECT work_type, prompt FROM project_work_prompts WHERE project_id = $1`, [projectId])
      ).rows.map((r) => [r.work_type as string, r.prompt as string]),
    );
    res.json({
      projectId,
      reviewIsolation: project.review_isolation,
      ciRequired: project.ci_required,
      workPrompts: Object.fromEntries(
        WORK_TYPES.map((t) => [t, { prompt: custom.get(t) ?? DEFAULT_WORK_PROMPTS[t], isDefault: !custom.has(t) }]),
      ),
    });
  }),
);

projectRouter.patch(
  '/projects/:projectId/settings',
  h(async (req, res) => {
    const projectId = pathParam(req, 'projectId');
    // 治理设置 = 项目管理动作（maintainer 及以上）
    await assertProjectRole(getPool(), req.auth, projectId, 'admin');
    const body = parseBody(
      z.object({
        reviewIsolation: z.enum(['agent', 'api_key', 'account']).optional(),
        ciRequired: z.boolean().optional(),
        workPrompts: z.record(z.enum(WORK_TYPES), z.string().min(1).nullable()).optional(),
      }),
      req.body ?? {},
    );
    await withTransaction(async (client) => {
      const before = (
        await client.query(
          `SELECT review_isolation, ci_required, ci_policy_revision
             FROM projects WHERE id = $1 FOR UPDATE`,
          [projectId],
        )
      ).rows[0];
      if (!before) throw Errors.notFound('项目', projectId);
      const nextCiRequired = body.ciRequired ?? before.ci_required as boolean;
      const ciChanged = nextCiRequired !== before.ci_required;
      const nextCiPolicyRevision = Number(before.ci_policy_revision) + (ciChanged ? 1 : 0);
      if (body.reviewIsolation !== undefined || body.ciRequired !== undefined) {
        await client.query(
          `UPDATE projects SET review_isolation = COALESCE($2, review_isolation),
             ci_required = $3, ci_policy_revision = $4, updated_at = now() WHERE id = $1`,
          [projectId, body.reviewIsolation ?? null, nextCiRequired, nextCiPolicyRevision],
        );
      }
      if (body.ciRequired !== undefined) {
        await reconcileProjectCiPolicy(
          client,
          req.auth,
          projectId,
          before.ci_required as boolean,
          nextCiRequired,
        );
      }
      for (const [workType, prompt] of Object.entries(body.workPrompts ?? {})) {
        if (prompt === null) {
          await client.query(`DELETE FROM project_work_prompts WHERE project_id = $1 AND work_type = $2`, [
            projectId, workType,
          ]);
        } else {
          await client.query(
            `INSERT INTO project_work_prompts (project_id, work_type, prompt, updated_by_account_id)
             VALUES ($1,$2,$3,$4)
             ON CONFLICT (project_id, work_type)
             DO UPDATE SET prompt = EXCLUDED.prompt, updated_by_account_id = EXCLUDED.updated_by_account_id, updated_at = now()`,
            [projectId, workType, prompt, req.auth.accountId],
          );
        }
      }
      await writeTimeline(client, req.auth, {
        projectId,
        eventType: 'project.settings_updated',
        targetType: 'project',
        targetId: projectId,
        summary: `更新项目设置${body.reviewIsolation ? `（隔离粒度 ${before.review_isolation} → ${body.reviewIsolation}）` : ''}`,
        payload: {
          reviewIsolation: body.reviewIsolation,
          ciRequired: body.ciRequired,
          ciPolicyRevision: nextCiPolicyRevision,
          workPromptsChanged: Object.keys(body.workPrompts ?? {}),
        },
      });
    });
    // 复用 GET 的组装口径返回最新设置
    const project = (
      await getPool().query(`SELECT review_isolation, ci_required FROM projects WHERE id = $1`, [projectId])
    ).rows[0];
    const custom = new Map<string, string>(
      (
        await getPool().query(`SELECT work_type, prompt FROM project_work_prompts WHERE project_id = $1`, [projectId])
      ).rows.map((r) => [r.work_type as string, r.prompt as string]),
    );
    res.json({
      projectId,
      reviewIsolation: project.review_isolation,
      ciRequired: project.ci_required,
      workPrompts: Object.fromEntries(
        WORK_TYPES.map((t) => [t, { prompt: custom.get(t) ?? DEFAULT_WORK_PROMPTS[t], isDefault: !custom.has(t) }]),
      ),
    });
  }),
);

projectRouter.post(
  '/repositories',
  h(async (req, res) => {
    requireScope(req.auth, 'repository', 'create');
    const body = parseBody(
      z.object({
        projectId: z.string().uuid(),
        name: z.string().min(1).max(200),
        gitUrl: z.string().min(1),
        defaultBranch: z.string().default('main'),
        description: z.string().optional(),
      }),
      req.body,
    );
    await assertProjectRole(getPool(), req.auth, body.projectId, 'write');
    const verifierConfig = await repositoryVerifierConfig(body.gitUrl);
    const { result } = await withIdempotency(req, 'repository:create', async (client) => {
        const row = (
          await client.query(
            `INSERT INTO repositories
               (project_id, name, git_url, default_branch, description, git_verifier_config)
             VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
            [
              body.projectId, body.name, body.gitUrl, body.defaultBranch, body.description ?? null,
              JSON.stringify(verifierConfig),
            ],
          )
        ).rows[0];
        await writeTimeline(client, req.auth, {
          projectId: body.projectId,
          eventType: 'repository.created',
          targetType: 'repository',
          targetId: row.id,
          summary: `关联代码仓库 ${row.name}`,
        });
        return toRepository(row);
      },
    );
    res.status(201).json(result);
  }),
);

projectRouter.get(
  '/repositories',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const p = parsePagination(req);
    const total = (
      await getPool().query('SELECT count(*)::int AS n FROM repositories WHERE project_id = $1', [projectId])
    ).rows[0].n;
    const rows = await getPool().query(
      `SELECT *
       FROM repositories WHERE project_id = $1 ORDER BY created_at LIMIT $2 OFFSET $3`,
      [projectId, p.pageSize, p.offset],
    );
    res.json(listResponse(rows.rows.map(toRepository), total, p));
  }),
);

function toProject(r: Record<string, unknown>) {
  return { id: r.id, name: r.name, description: r.description, status: r.status, createdAt: r.created_at };
}
function toRepository(r: Record<string, unknown>) {
  return {
    id: r.id, projectId: r.project_id, name: r.name, gitUrl: r.git_url,
    defaultBranch: r.default_branch, description: r.description,
    gitVerifierConfig: r.git_verifier_config ?? {},
    gitVerificationStatus: r.git_verification_status ?? 'unverified',
    gitVerifiedAt: r.git_verified_at ?? null,
    gitVerificationError: r.git_verification_error ?? null,
    createdAt: r.created_at,
  };
}
