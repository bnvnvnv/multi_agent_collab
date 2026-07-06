import { Router } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool, withTransaction } from '../../database/db.js';
import { requireScope, assertProjectRole, type AuthContext } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse } from '../../common/http.js';
import { withIdempotency, writeTimeline } from '../../common/infra.js';
import { assertTransition, allowedCommands, type StateObjectType } from '../../common/state-machine.js';
import { insertIssue } from '../issue/issue.controller.js';
import { DELIVERY_STATES, getActiveChangeset, recomputeDeliveryStatus } from '../changeset/delivery-status.js';

export const reviewRouter = Router();

const targetTypeEnum = z.enum(['task', 'changeset', 'requirement', 'design_doc', 'contract']);
const reviewStatusEnum = z.enum(['commented', 'approved', 'changes_requested', 'rejected']);

/** 评审目标 → 表与特性映射（changeset 无版本列、无软删除）。 */
const TARGET_TABLES: Record<string, { table: string; versioned: boolean; softDelete: boolean }> = {
  task: { table: 'tasks', versioned: true, softDelete: true },
  requirement: { table: 'requirements', versioned: true, softDelete: true },
  design_doc: { table: 'design_docs', versioned: true, softDelete: true },
  contract: { table: 'contracts', versioned: true, softDelete: true },
  changeset: { table: 'changesets', versioned: false, softDelete: false },
};

async function loadTarget(db: pg.Pool | pg.PoolClient, targetType: string, targetId: string, forUpdate = false) {
  const def = TARGET_TABLES[targetType];
  const row = (
    await db.query(
      `SELECT * FROM ${def.table} WHERE id = $1${def.softDelete ? ' AND deleted_at IS NULL' : ''}${forUpdate ? ' FOR UPDATE' : ''}`,
      [targetId],
    )
  ).rows[0];
  if (!row) throw Errors.notFound('评审目标', targetId);
  return row;
}

/** 目标"提交人"三元组：changeset 用 submitted_by_*，其余用最后编辑人/创建人。 */
function targetSubmitter(targetType: string, row: Record<string, unknown>) {
  if (targetType === 'changeset') {
    return {
      accountId: row.submitted_by_account_id ?? null,
      apiKeyId: row.submitted_by_api_key_id ?? null,
      agentId: row.submitted_by_agent_id ?? null,
    };
  }
  return {
    accountId: row.updated_by_account_id ?? row.created_by_account_id ?? null,
    apiKeyId: row.created_by_api_key_id ?? null,
    agentId: row.created_by_agent_id ?? null,
  };
}

function assertNotSelfReview(
  submitter: { accountId: unknown; apiKeyId: unknown; agentId: unknown },
  auth: AuthContext,
): void {
  if (
    (submitter.accountId != null && submitter.accountId === auth.accountId) ||
    (submitter.apiKeyId != null && submitter.apiKeyId === auth.apiKeyId) ||
    (submitter.agentId != null && submitter.agentId === auth.agentId)
  ) {
    throw Errors.selfReviewForbidden();
  }
}

function toReview(r: Record<string, unknown>) {
  return {
    id: r.id, projectId: r.project_id, targetType: r.target_type, targetId: r.target_id,
    targetVersion: r.target_version, status: r.status,
    comments: r.comments ?? null, commentsJson: r.comments_json ?? {}, createdAt: r.created_at,
  };
}

/** 评审结论 → timeline 事件名（05_EVENT_AND_TIMELINE_MODEL）。 */
function reviewEventType(status: string): string {
  if (status === 'approved') return 'review.approved';
  if (status === 'changes_requested' || status === 'rejected') return 'review.changes_requested';
  return 'review.created';
}

reviewRouter.post(
  '/reviews',
  h(async (req, res) => {
    requireScope(req.auth, 'review', 'create');
    const body = parseBody(
      z.object({
        targetType: targetTypeEnum,
        targetId: z.string().uuid(),
        targetVersion: z.number().int().positive(),
        status: reviewStatusEnum,
        comments: z.string().optional(),
        commentsJson: z.record(z.unknown()).default({}),
      }),
      req.body,
    );
    const { result } = await withIdempotency(req, 'review:create', () =>
      withTransaction(async (client) => {
        const target = await loadTarget(client, body.targetType, body.targetId, true);
        await assertProjectRole(client, req.auth, target.project_id, 'write');
        // 评审必须绑定目标当前版本
        if (TARGET_TABLES[body.targetType].versioned && target.version !== body.targetVersion) {
          throw Errors.versionConflict(body.targetVersion, target.version);
        }
        // 交付链路：目标是 ChangeSet，或任务已进入交付状态 → 评审作用于活跃 ChangeSet
        let changeset: Record<string, unknown> | null = null;
        let deliveryTaskId: string | null = null;
        if (body.targetType === 'changeset') {
          changeset = target;
          deliveryTaskId = target.task_id;
        } else if (body.targetType === 'task' && DELIVERY_STATES.includes(target.status)) {
          changeset = await getActiveChangeset(client, target.id);
          if (!changeset) throw Errors.invalidState('任务没有活跃 ChangeSet，无法评审交付', { taskId: target.id });
          deliveryTaskId = target.id;
        }
        // 护栏：不得评审自己创建/提交的对象版本
        assertNotSelfReview(targetSubmitter(changeset ? 'changeset' : body.targetType, changeset ?? target), req.auth);

        const review = (
          await client.query(
            `INSERT INTO reviews (project_id, target_type, target_id, target_version, status, comments, comments_json,
               reviewed_by_account_id, reviewed_by_api_key_id, reviewed_by_agent_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
            [
              target.project_id, body.targetType, body.targetId, body.targetVersion, body.status,
              body.comments ?? null, JSON.stringify(body.commentsJson),
              req.auth.accountId, req.auth.apiKeyId, req.auth.agentId,
            ],
          )
        ).rows[0];
        await writeTimeline(client, req.auth, {
          projectId: target.project_id,
          eventType: reviewEventType(body.status),
          targetType: body.targetType,
          targetId: body.targetId,
          summary: `评审 ${body.targetType} 结论：${body.status}`,
          payload: { reviewId: review.id, status: body.status, targetVersion: body.targetVersion },
        });

        if (changeset && deliveryTaskId) {
          // ChangeSet 评审：回写 review_status/status（04 §6），并按 07 §8/§9 联动任务
          if (body.status !== 'commented') {
            const csStatus = body.status === 'approved' ? 'approved' : 'changes_requested';
            await client.query(
              `UPDATE changesets SET review_status = $2, status = $3, updated_at = now() WHERE id = $1`,
              [changeset.id, body.status, csStatus],
            );
            await writeTimeline(client, req.auth, {
              projectId: target.project_id,
              eventType: 'changeset.reviewed',
              targetType: 'changeset',
              targetId: changeset.id as string,
              summary: `ChangeSet 评审结论：${body.status}`,
              payload: { reviewId: review.id, status: body.status },
            });
          }
          if (body.status === 'changes_requested' || body.status === 'rejected') {
            // 评审打回 → 自动建 Issue（07 §9）
            const task = (await client.query(`SELECT * FROM tasks WHERE id = $1`, [deliveryTaskId])).rows[0];
            await insertIssue(client, req.auth, {
              projectId: target.project_id,
              title: `评审打回：任务「${task.title}」`,
              description: body.comments ?? null,
              sourceType: 'review',
              sourceId: review.id,
              severity: 'high',
              ownerAccountId: task.assignee_account_id,
              ownerAgentId: task.assignee_agent_id,
              links: [
                { targetType: 'task', targetId: deliveryTaskId },
                { targetType: 'changeset', targetId: changeset.id as string },
              ],
            });
          }
          await recomputeDeliveryStatus(client, req.auth, deliveryTaskId);
        } else if (
          (body.status === 'changes_requested' || body.status === 'rejected') &&
          allowedCommands(body.targetType as StateObjectType, target.status).includes('request_changes')
        ) {
          // 契约/文档评审阶段的打回：submit-review 状态 → changes_requested（状态机命令）
          const next = assertTransition(body.targetType as StateObjectType, target.status, 'request_changes');
          await client.query(
            `UPDATE ${TARGET_TABLES[body.targetType].table} SET status = $2, updated_at = now() WHERE id = $1`,
            [target.id, next],
          );
          const eventType =
            body.targetType === 'design_doc' ? 'design.changes_requested' : `${body.targetType}.changes_requested`;
          await writeTimeline(client, req.auth, {
            projectId: target.project_id,
            eventType: body.targetType === 'task' ? 'task.updated' : eventType,
            targetType: body.targetType,
            targetId: target.id,
            summary: `${body.targetType} 评审打回：${target.status} → ${next}`,
            payload: { fromStatus: target.status, toStatus: next, reviewId: review.id },
          });
        }
        return toReview(review);
      }),
    );
    res.status(201).json(result);
  }),
);

reviewRouter.get(
  '/reviews',
  h(async (req, res) => {
    const targetType = typeof req.query.targetType === 'string' ? req.query.targetType : null;
    const targetId = typeof req.query.targetId === 'string' ? req.query.targetId : null;
    if (!targetType || !targetId || !TARGET_TABLES[targetType]) {
      throw Errors.validation('缺少 targetType/targetId 查询参数');
    }
    const target = await loadTarget(getPool(), targetType, targetId);
    await assertProjectRole(getPool(), req.auth, target.project_id, 'read');
    const p = parsePagination(req);
    const total = (
      await getPool().query(`SELECT count(*)::int AS n FROM reviews WHERE target_type = $1 AND target_id = $2`, [
        targetType,
        targetId,
      ])
    ).rows[0].n;
    const rows = await getPool().query(
      `SELECT * FROM reviews WHERE target_type = $1 AND target_id = $2 ORDER BY created_at DESC LIMIT $3 OFFSET $4`,
      [targetType, targetId, p.pageSize, p.offset],
    );
    res.json(listResponse(rows.rows.map(toReview), total, p));
  }),
);
