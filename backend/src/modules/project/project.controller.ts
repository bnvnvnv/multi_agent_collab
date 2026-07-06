import { Router } from 'express';
import { z } from 'zod';
import { getPool, withTransaction } from '../../database/db.js';
import { requireScope, assertProjectRole } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { withIdempotency, writeTimeline } from '../../common/infra.js';

export const projectRouter = Router();

projectRouter.post(
  '/projects',
  h(async (req, res) => {
    requireScope(req.auth, 'project', 'create');
    const body = parseBody(
      z.object({ name: z.string().min(1).max(200), description: z.string().optional() }),
      req.body,
    );
    const { result } = await withIdempotency(req, 'project:create', () =>
      withTransaction(async (client) => {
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
      }),
    );
    res.status(201).json(result);
  }),
);

projectRouter.get(
  '/projects',
  h(async (req, res) => {
    const p = parsePagination(req);
    const total = (
      await getPool().query(
        `SELECT count(*)::int AS n FROM projects pr
         JOIN project_members m ON m.project_id = pr.id AND m.account_id = $1`,
        [req.auth.accountId],
      )
    ).rows[0].n;
    const rows = await getPool().query(
      `SELECT pr.id, pr.name, pr.description, pr.status, pr.created_at, m.role AS my_role
       FROM projects pr JOIN project_members m ON m.project_id = pr.id AND m.account_id = $1
       ORDER BY pr.created_at DESC LIMIT $2 OFFSET $3`,
      [req.auth.accountId, p.pageSize, p.offset],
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
    const { result } = await withIdempotency(req, 'repository:create', () =>
      withTransaction(async (client) => {
        const row = (
          await client.query(
            `INSERT INTO repositories (project_id, name, git_url, default_branch, description)
             VALUES ($1,$2,$3,$4,$5) RETURNING id, project_id, name, git_url, default_branch, description, created_at`,
            [body.projectId, body.name, body.gitUrl, body.defaultBranch, body.description ?? null],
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
      }),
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
      `SELECT id, project_id, name, git_url, default_branch, description, created_at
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
    defaultBranch: r.default_branch, description: r.description, createdAt: r.created_at,
  };
}
