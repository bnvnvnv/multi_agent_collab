import { Router } from 'express';
import { getPool } from '../../database/db.js';
import { assertProjectRole } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parsePagination, listResponse } from '../../common/http.js';

export const timelineRouter = Router();

/**
 * 项目时间线（05_EVENT_AND_TIMELINE_MODEL §5）。
 * actor 返回解析后的展示身份（displayName），永不返回 API Key 明文；
 * actor_api_key_id 仅作为过滤条件（actorApiKeyId 查询参数），响应中不回显。
 */
timelineRouter.get(
  '/timeline',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const p = parsePagination(req);

    const params: unknown[] = [projectId];
    let where = `project_id = $1`;
    const stringFilters: Array<[string, string]> = [
      ['targetType', 'target_type'],
      ['targetId', 'target_id'],
      ['actorAccountId', 'actor_account_id'],
      ['actorApiKeyId', 'actor_api_key_id'],
    ];
    for (const [queryKey, column] of stringFilters) {
      const v = typeof req.query[queryKey] === 'string' ? (req.query[queryKey] as string) : null;
      if (v) {
        params.push(v);
        where += ` AND ${column} = $${params.length}`;
      }
    }
    const from = typeof req.query.from === 'string' ? req.query.from : null;
    if (from) {
      params.push(from);
      where += ` AND created_at >= $${params.length}`;
    }
    const to = typeof req.query.to === 'string' ? req.query.to : null;
    if (to) {
      params.push(to);
      where += ` AND created_at <= $${params.length}`;
    }

    const total = (
      await getPool().query(`SELECT count(*)::int AS n FROM timeline_events WHERE ${where}`, params)
    ).rows[0].n;
    const rows = (
      await getPool().query(
        `SELECT * FROM timeline_events WHERE ${where}
         ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, p.pageSize, p.offset],
      )
    ).rows;
    const items = rows.map((r) => ({
      id: r.id,
      projectId: r.project_id,
      eventType: r.event_type,
      targetType: r.target_type,
      targetId: r.target_id,
      actor: {
        accountId: r.actor_account_id,
        agentId: r.actor_agent_id ?? null,
        displayName: r.actor_display_name,
      },
      summary: r.summary,
      payload: r.payload ?? {},
      createdAt: r.created_at,
    }));
    res.json(listResponse(items, total, p));
  }),
);
