import { Router } from 'express';
import { z } from 'zod';
import { getPool, withTransaction } from '../../database/db.js';
import { assertProjectRole, requireScope } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse } from '../../common/http.js';
import { writeTimeline } from '../../common/infra.js';

/**
 * 决策记录（R2 P2"名存实亡"补写入口）：会议/私聊里的架构与取舍决策必须落库，
 * 否则分布在各电脑上的本地 Agent 永远拿不到这部分上下文（context-package 会带最近 20 条）。
 */
export const decisionRouter = Router();

function toDecision(r: Record<string, unknown>) {
  return {
    id: r.id, projectId: r.project_id, title: r.title, context: r.context ?? null,
    options: r.options_json ?? [], decision: r.decision, consequences: r.consequences ?? null,
    status: r.status, createdAt: r.created_at,
  };
}

decisionRouter.post(
  '/decisions',
  h(async (req, res) => {
    requireScope(req.auth, 'decision', 'create');
    const body = parseBody(
      z.object({
        projectId: z.string().uuid(),
        title: z.string().min(1).max(300),
        context: z.string().optional(),
        options: z.array(z.object({ option: z.string().min(1), pros: z.string().optional(), cons: z.string().optional() })).default([]),
        decision: z.string().min(1),
        consequences: z.string().optional(),
        status: z.enum(['proposed', 'accepted', 'superseded']).default('accepted'),
      }),
      req.body,
    );
    const result = await withTransaction(async (client) => {
      await assertProjectRole(client, req.auth, body.projectId, 'write');
      const row = (
        await client.query(
          `INSERT INTO decision_records (project_id, title, context, options_json, decision, consequences, status,
             created_by_account_id, created_by_api_key_id, created_by_agent_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
          [
            body.projectId, body.title, body.context ?? null, JSON.stringify(body.options),
            body.decision, body.consequences ?? null, body.status,
            req.auth.accountId, req.auth.apiKeyId, req.auth.agentId,
          ],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: body.projectId,
        eventType: 'decision.recorded',
        targetType: 'decision',
        targetId: row.id as string,
        summary: `记录决策「${body.title}」：${body.decision.slice(0, 80)}`,
        payload: { status: body.status },
      });
      return toDecision(row);
    });
    res.status(201).json(result);
  }),
);

decisionRouter.get(
  '/decisions',
  h(async (req, res) => {
    const projectId = typeof req.query.projectId === 'string' ? req.query.projectId : null;
    if (!projectId) throw Errors.validation('缺少 projectId 查询参数');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    const p = parsePagination(req);
    const total = (
      await getPool().query(`SELECT count(*)::int AS n FROM decision_records WHERE project_id = $1`, [projectId])
    ).rows[0].n;
    const rows = (
      await getPool().query(
        `SELECT * FROM decision_records WHERE project_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
        [projectId, p.pageSize, p.offset],
      )
    ).rows;
    res.json(listResponse(rows.map(toDecision), total, p));
  }),
);
