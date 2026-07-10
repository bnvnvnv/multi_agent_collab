import { Router } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool, withTransaction } from '../../database/db.js';
import { requireScope, assertProjectRole, assertNotSameActor, type AuthContext } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse, pathParam } from '../../common/http.js';
import { withIdempotency, writeTimeline } from '../../common/infra.js';
import { assertTransition } from '../../common/state-machine.js';
import { ESCALATION_LIMIT, escalateAndBlockTask } from './escalation.js';

export const issueRouter = Router();

const severityEnum = z.enum(['low', 'medium', 'high', 'critical']);
const sourceTypeEnum = z.enum(['test_run', 'review', 'conflict', 'manual']);
/** open/fixing 阶段可裁决的终态（04_STATUS_MACHINES §9）。 */
const VERDICT_REASONS = ['wont_fix', 'duplicate', 'invalid'] as const;

export interface AutoIssueInput {
  projectId: string;
  title: string;
  description?: string | null;
  // escalation：打回循环超限自动升级（对抗审核 P1）；ci_run：CI 失败自动建单（09_CI_INTEGRATION）
  sourceType: 'test_run' | 'review' | 'conflict' | 'manual' | 'escalation' | 'ci_run';
  sourceId?: string | null;
  severity: string;
  ownerAccountId?: string | null;
  ownerAgentId?: string | null;
  links?: Array<{ targetType: string; targetId: string; relationType?: string }>;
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
  return {
    id: r.id, seq: r.seq, projectId: r.project_id, title: r.title, description: r.description,
    sourceType: r.source_type, sourceId: r.source_id ?? null,
    severity: r.severity, status: r.status,
    ownerAccountId: r.owner_account_id ?? null, ownerAgentId: r.owner_agent_id ?? null,
    metadata: r.metadata ?? {}, createdAt: r.created_at, updatedAt: r.updated_at,
    closedAt: r.closed_at ?? null,
  };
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
              targetType: z.string().min(1),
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
    let where = `project_id = $1`;
    for (const key of ['status', 'severity', 'sourceType'] as const) {
      const v = typeof req.query[key] === 'string' ? (req.query[key] as string) : null;
      if (v) {
        params.push(v);
        where += ` AND ${key === 'sourceType' ? 'source_type' : key} = $${params.length}`;
      }
    }
    const total = (await getPool().query(`SELECT count(*)::int AS n FROM issues WHERE ${where}`, params)).rows[0].n;
    const rows = await getPool().query(
      `SELECT * FROM issues WHERE ${where} ORDER BY created_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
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
    const links = await getPool().query(
      `SELECT target_type, target_id, relation_type FROM issue_links WHERE issue_id = $1 AND deleted_at IS NULL`,
      [row.id],
    );
    res.json({
      ...toIssue(row),
      links: links.rows.map((l) => ({ targetType: l.target_type, targetId: l.target_id, relationType: l.relation_type })),
    });
  }),
);

/**
 * 分诊指派（UI 重设计 §9.1 triage 工种的落地动作）：设置修复责任人、校准严重级。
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
    const body = parseBody(z.object({ resolution: z.string().min(1) }), req.body);
    const result = await withTransaction(async (client) => {
      const row = await loadIssue(client, pathParam(req, 'issueId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      const target = assertTransition('issue', row.status, 'resolve');
      // 记录 resolve 人，供 verify 阶段禁止自验证（SELF_REVIEW_FORBIDDEN）
      const metadata = {
        ...(row.metadata ?? {}),
        resolution: body.resolution,
        resolvedByAccountId: req.auth.accountId,
        resolvedByApiKeyId: req.auth.apiKeyId,
        resolvedByAgentId: req.auth.agentId,
        resolvedAt: new Date().toISOString(),
      };
      const updated = (
        await client.query(
          `UPDATE issues SET status = $2, metadata = $3, updated_at = now() WHERE id = $1 RETURNING *`,
          [row.id, target, JSON.stringify(metadata)],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: row.project_id,
        eventType: 'issue.resolved',
        targetType: 'issue',
        targetId: row.id,
        summary: `Issue「${row.title}」已修复，等待验证`,
        payload: { fromStatus: row.status, toStatus: target, resolution: body.resolution },
      });
      return toIssue(updated);
    });
    res.json(result);
  }),
);

issueRouter.post(
  '/issues/:issueId/verify',
  h(async (req, res) => {
    requireScope(req.auth, 'issue', 'update');
    const body = parseBody(z.object({ passed: z.boolean(), note: z.string().optional() }), req.body);
    const result = await withTransaction(async (client) => {
      const row = await loadIssue(client, pathParam(req, 'issueId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      const meta = (row.metadata ?? {}) as Record<string, unknown>;
      // 验证人不得是 resolve 人（粒度按项目 review_isolation，D1）
      await assertNotSameActor(client, row.project_id, {
        accountId: meta.resolvedByAccountId, apiKeyId: meta.resolvedByApiKeyId, agentId: meta.resolvedByAgentId,
      }, req.auth);
      if (body.passed) {
        // resolved → verified，验证通过后自动关闭（verified → closed）
        const verified = assertTransition('issue', row.status, 'verify_pass');
        const closed = assertTransition('issue', verified, 'close');
        const updated = (
          await client.query(
            `UPDATE issues SET status = $2, closed_at = now(), updated_at = now() WHERE id = $1 RETURNING *`,
            [row.id, closed],
          )
        ).rows[0];
        await writeTimeline(client, req.auth, {
          projectId: row.project_id,
          eventType: 'issue.verified',
          targetType: 'issue',
          targetId: row.id,
          summary: `Issue「${row.title}」验证通过`,
          payload: { passed: true, note: body.note },
        });
        await writeTimeline(client, req.auth, {
          projectId: row.project_id,
          eventType: 'issue.closed',
          targetType: 'issue',
          targetId: row.id,
          summary: `Issue「${row.title}」验证通过后自动关闭`,
          payload: { fromStatus: verified, toStatus: closed },
        });
        return toIssue(updated);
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
        payload: { passed: false, note: body.note, fromStatus: row.status, toStatus: target, verifyFailCount },
      });
      // 同一 Issue verify 失败 ≥ 上限 → 关联任务自动 blocked + critical 升级 Issue（对抗审核 P1）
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
      return { ...toIssue(updated), escalationIssueId };
    });
    res.json(result);
  }),
);

issueRouter.post(
  '/issues/:issueId/close',
  h(async (req, res) => {
    requireScope(req.auth, 'issue', 'update');
    const body = parseBody(
      z.object({ reason: z.enum(VERDICT_REASONS).optional(), note: z.string().optional() }),
      req.body ?? {},
    );
    const result = await withTransaction(async (client) => {
      const row = await loadIssue(client, pathParam(req, 'issueId'), true);
      await assertProjectRole(client, req.auth, row.project_id, 'write');
      // 带 reason：open/fixing 裁决为 wont_fix/duplicate/invalid；否则 verified → closed
      const target = assertTransition('issue', row.status, body.reason ?? 'close');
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
        payload: { fromStatus: row.status, toStatus: target, reason: body.reason, note: body.note },
      });
      return toIssue(updated);
    });
    res.json(result);
  }),
);
