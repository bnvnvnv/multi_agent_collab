import { Router } from 'express';
import { getPool } from '../../database/db.js';
import { assertProjectRole } from '../../common/auth.js';
import { h, listResponse, parsePagination, pathParam } from '../../common/http.js';
import { writeAudit } from '../../common/infra.js';

export const auditRouter = Router();

auditRouter.get(
  '/projects/:projectId/audit-logs',
  h(async (req, res) => {
    const projectId = pathParam(req, 'projectId');
    await assertProjectRole(getPool(), req.auth, projectId, 'admin');
    const p = parsePagination(req, 100);
    const params: unknown[] = [projectId];
    const predicates = ['project_id = $1'];

    if (typeof req.query.action === 'string' && req.query.action) {
      params.push(req.query.action);
      predicates.push(`action = $${params.length}`);
    }
    if (req.query.success === 'true' || req.query.success === 'false') {
      params.push(req.query.success === 'true');
      predicates.push(`success = $${params.length}`);
    }

    const where = predicates.join(' AND ');
    const total = (
      await getPool().query(`SELECT count(*)::int AS n FROM audit_logs WHERE ${where}`, params)
    ).rows[0].n;
    const rows = (
      await getPool().query(
        `SELECT id, project_id, account_id, api_key_id, agent_id, action, target_type, target_id,
                request_id, idempotency_key, request_method, request_path, success, error_code,
                timeline_event_id, metadata, created_at
           FROM audit_logs
          WHERE ${where}
          ORDER BY created_at DESC, id DESC
          LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, p.pageSize, p.offset],
      )
    ).rows;

    await writeAudit(req.auth, {
      projectId,
      action: 'audit_logs.read',
      targetType: 'project',
      targetId: projectId,
      success: true,
      metadata: { filters: { action: req.query.action ?? null, success: req.query.success ?? null } },
    });

    res.json(
      listResponse(
        rows.map((row) => ({
          id: row.id,
          projectId: row.project_id,
          accountId: row.account_id ?? null,
          apiKeyId: row.api_key_id ?? null,
          agentId: row.agent_id ?? null,
          action: row.action,
          targetType: row.target_type ?? null,
          targetId: row.target_id ?? null,
          requestId: row.request_id ?? null,
          idempotencyKey: row.idempotency_key ?? null,
          requestMethod: row.request_method ?? null,
          requestPath: row.request_path ?? null,
          success: row.success,
          errorCode: row.error_code ?? null,
          timelineEventId: row.timeline_event_id ?? null,
          metadata: row.metadata ?? {},
          createdAt: row.created_at,
        })),
        total,
        p,
      ),
    );
  }),
);
