import { Router } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool, withTransaction } from '../../database/db.js';
import { requireScope, assertProjectRole, assertProjectCapability, assertNotSameActor } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, parsePagination, listResponse } from '../../common/http.js';
import { withIdempotency, writeTimeline } from '../../common/infra.js';
import { assertTransition, type StateObjectType } from '../../common/state-machine.js';
import { recomputeUpstreamStatus } from '../../common/upstream-status.js';
import { insertIssue } from '../issue/issue.controller.js';
import { recomputeDeliveryStatus } from '../changeset/delivery-status.js';
import {
  closeReviewRound,
  loadOpenReviewRound,
  loadReviewRound,
  toReviewRound,
  type ReviewRoundTarget,
} from './review-rounds.js';
import {
  FEATURE_REVIEW_STAGES,
  FEATURE_STAGE_LABELS,
  applyFeatureStageReviewDecision,
  assertFeatureStageReviewDecisionCurrent,
  assertFeatureStageReviewerIndependent,
  type FeatureReviewStage,
} from './feature-stage-review.js';
import { closeApprovedReviewRemediations } from './review-issue-remediation.js';

export const reviewRouter = Router();

const targetTypeEnum = z.enum(['task', 'changeset', 'requirement', 'feature', 'design_doc', 'contract']);
const targetStageEnum = z.enum(FEATURE_REVIEW_STAGES);
const reviewStatusEnum = z.enum(['commented', 'approved', 'changes_requested', 'rejected']);

/** 评审目标 → 表与特性映射（changeset 无版本列、无软删除）。 */
const TARGET_TABLES: Record<string, { table: string; versioned: boolean; softDelete: boolean }> = {
  task: { table: 'tasks', versioned: true, softDelete: true },
  requirement: { table: 'requirements', versioned: true, softDelete: true },
  feature: { table: 'features', versioned: false, softDelete: true },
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

function toReview(r: Record<string, unknown>) {
  return {
    id: r.id, projectId: r.project_id, targetType: r.target_type, targetId: r.target_id,
    targetStage: r.target_stage ?? null, reviewRoundId: r.review_round_id,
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

const REVIEW_TARGET_LABELS: Record<'task' | 'requirement' | 'design_doc' | 'contract', string> = {
  task: '任务',
  requirement: '需求',
  design_doc: '设计',
  contract: '契约',
};

function reviewTargetTitle(targetType: keyof typeof REVIEW_TARGET_LABELS, target: Record<string, unknown>): string {
  return String(targetType === 'contract' ? target.name : target.title);
}

function reviewIssueOwner(target: Record<string, unknown>): { accountId: string | null; agentId: string | null } {
  for (const prefix of ['assignee', 'updated_by', 'created_by']) {
    const accountId = target[`${prefix}_account_id`] as string | null | undefined;
    const agentId = target[`${prefix}_agent_id`] as string | null | undefined;
    if (accountId != null || agentId != null) return { accountId: accountId ?? null, agentId: agentId ?? null };
  }
  return { accountId: null, agentId: null };
}

reviewRouter.post(
  '/reviews',
  h(async (req, res) => {
    requireScope(req.auth, 'review', 'create');
    const body = parseBody(
      z.object({
        reviewRoundId: z.string().uuid(),
        // Deprecated target fields are accepted only to detect mismatches. The round is authoritative.
        targetType: targetTypeEnum.optional(),
        targetId: z.string().uuid().optional(),
        targetStage: targetStageEnum.optional(),
        targetVersion: z.number().int().positive().optional(),
        status: reviewStatusEnum,
        comments: z.string().optional(),
        commentsJson: z.record(z.unknown()).default({}),
      }),
      req.body,
    );
    const { result } = await withIdempotency(req, 'review:create', async (client) => {
      const reviewRound = await loadReviewRound(client, body.reviewRoundId, true);
      if (reviewRound.status !== 'open') {
        throw Errors.invalidState('评审轮次已经结束', {
          reviewRoundId: reviewRound.id,
          status: reviewRound.status,
        });
      }
      const targetType = reviewRound.target_type as ReviewRoundTarget;
      if (!TARGET_TABLES[targetType]) {
        throw Errors.conflict('INVALID_REVIEW_TARGET', '评审轮次的目标类型无效', { targetType });
      }
      if (
        (body.targetType && body.targetType !== targetType) ||
        (body.targetId && body.targetId !== reviewRound.target_id) ||
        (body.targetStage && body.targetStage !== reviewRound.target_stage) ||
        (body.targetVersion && body.targetVersion !== reviewRound.revision_number)
      ) {
        throw Errors.validation('请求中的旧目标字段与 reviewRoundId 不匹配', {
          reviewRoundId: reviewRound.id,
          targetType,
          targetId: reviewRound.target_id,
          targetStage: reviewRound.target_stage ?? null,
          targetVersion: reviewRound.revision_number,
        });
      }

      const target = await loadTarget(client, targetType, reviewRound.target_id, true);
      if (target.project_id !== reviewRound.project_id) {
        throw Errors.conflict('REVIEW_TARGET_MISMATCH', '评审轮次与目标项目不匹配', {
          reviewRoundId: reviewRound.id,
        });
      }
      await assertProjectRole(client, req.auth, reviewRound.project_id, 'write');
      await assertProjectCapability(client, req.auth, reviewRound.project_id, 'review:create');
      if (TARGET_TABLES[targetType].versioned && target.version !== reviewRound.revision_number) {
        throw Errors.versionConflict(reviewRound.revision_number, target.version);
      }
      await assertNotSameActor(
        client,
        reviewRound.project_id,
        {
          accountId: reviewRound.submitted_by_account_id,
          apiKeyId: reviewRound.submitted_by_api_key_id,
          agentId: reviewRound.submitted_by_agent_id,
        },
        req.auth,
      );
      if (targetType === 'feature') {
        await assertFeatureStageReviewerIndependent(client, req.auth, reviewRound);
        // Evidence drift must never be approved, but an independent reviewer still needs a
        // terminal rejection path to close the stale round and return work to the same stage.
        if (body.status === 'approved') {
          await assertFeatureStageReviewDecisionCurrent(client, reviewRound);
        }
      }

      const review = (
        await client.query(
          `INSERT INTO reviews
             (project_id, review_round_id, target_type, target_id, target_stage, target_version, status,
              comments, comments_json, reviewed_by_account_id, reviewed_by_api_key_id, reviewed_by_agent_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
           RETURNING *`,
          [
            reviewRound.project_id,
            reviewRound.id,
            targetType,
            reviewRound.target_id,
            reviewRound.target_stage ?? null,
            reviewRound.revision_number,
            body.status,
            body.comments ?? null,
            JSON.stringify(body.commentsJson),
            req.auth.accountId,
            req.auth.apiKeyId,
            req.auth.agentId,
          ],
        )
      ).rows[0];
      await writeTimeline(client, req.auth, {
        projectId: reviewRound.project_id,
        eventType: reviewEventType(body.status),
        targetType: targetType === 'feature' ? 'feature' : targetType,
        targetId: reviewRound.target_id,
        summary: targetType === 'feature'
          ? `评审功能点${FEATURE_STAGE_LABELS[reviewRound.target_stage as FeatureReviewStage]} Revision v${reviewRound.revision_number} 结论：${body.status}`
          : `评审 ${targetType} Revision v${reviewRound.revision_number} 结论：${body.status}`,
        payload: {
          reviewId: review.id,
          reviewRoundId: reviewRound.id,
          status: body.status,
          revisionId: reviewRound.revision_id,
          revisionNumber: reviewRound.revision_number,
          targetStage: reviewRound.target_stage ?? null,
        },
      });

      if (body.status === 'commented') {
        return { ...toReview(review), reviewRound: toReviewRound(reviewRound) };
      }

      if (targetType === 'feature') {
        await applyFeatureStageReviewDecision(client, req.auth, {
          feature: target,
          review,
          reviewRound,
          status: body.status,
          comments: body.comments,
        });
        if (body.status === 'approved' && reviewRound.target_stage === 'acceptance') {
          await recomputeUpstreamStatus(client, req.auth, { featureId: target.id as string });
        }
      } else if (targetType === 'changeset') {
        const deliveryTaskId = target.task_id as string;
        const changesetStatus = body.status === 'approved' ? 'approved' : 'changes_requested';
        await client.query(
          `UPDATE changesets SET review_status = $2, status = $3, updated_at = now() WHERE id = $1`,
          [target.id, body.status, changesetStatus],
        );
        await writeTimeline(client, req.auth, {
          projectId: reviewRound.project_id,
          eventType: 'changeset.reviewed',
          targetType: 'changeset',
          targetId: target.id,
          summary: `ChangeSet 评审结论：${body.status}`,
          payload: { reviewId: review.id, reviewRoundId: reviewRound.id, status: body.status },
        });
        if (body.status === 'changes_requested' || body.status === 'rejected') {
          const task = (await client.query(`SELECT * FROM tasks WHERE id = $1`, [deliveryTaskId])).rows[0];
          if (!task) throw Errors.notFound('任务', deliveryTaskId);
          await insertIssue(client, req.auth, {
            projectId: reviewRound.project_id,
            title: `评审打回：任务「${task.title}」`,
            description: body.comments ?? null,
            sourceType: 'review',
            sourceId: review.id,
            severity: 'high',
            ownerAccountId: task.assignee_account_id,
            ownerAgentId: task.assignee_agent_id,
            links: [
              { targetType: 'task', targetId: deliveryTaskId },
              { targetType: 'changeset', targetId: target.id as string },
            ],
          });
        }
        await recomputeDeliveryStatus(client, req.auth, deliveryTaskId);
      } else {
        const command = body.status === 'approved' ? 'approve' : 'request_changes';
        const next = assertTransition(targetType as StateObjectType, target.status, command);
        await client.query(
          `UPDATE ${TARGET_TABLES[targetType].table}
              SET status = $2, updated_by_account_id = $3, updated_by_api_key_id = $4,
                  updated_by_agent_id = $5, updated_at = now()
            WHERE id = $1`,
          [target.id, next, req.auth.accountId, req.auth.apiKeyId, req.auth.agentId],
        );
        const approved = body.status === 'approved';
        const eventPrefix = targetType === 'design_doc' ? 'design' : targetType;
        await writeTimeline(client, req.auth, {
          projectId: reviewRound.project_id,
          eventType: targetType === 'task'
            ? (approved ? 'task.approved' : 'task.updated')
            : `${eventPrefix}.${approved ? 'approved' : 'changes_requested'}`,
          targetType,
          targetId: target.id,
          summary: `${targetType} 评审${approved ? '通过' : '打回'}：${target.status} → ${next}`,
          payload: {
            fromStatus: target.status,
            toStatus: next,
            reviewId: review.id,
            reviewRoundId: reviewRound.id,
          },
        });

        if (approved) {
          await closeApprovedReviewRemediations(client, req.auth, reviewRound, review);
        } else {
          const issueTargetType = targetType as keyof typeof REVIEW_TARGET_LABELS;
          const owner = reviewIssueOwner(target);
          await insertIssue(client, req.auth, {
            projectId: reviewRound.project_id,
            title: `评审打回：${REVIEW_TARGET_LABELS[issueTargetType]}「${reviewTargetTitle(issueTargetType, target)}」`,
            description: body.comments ?? null,
            sourceType: 'review',
            sourceId: review.id,
            severity: 'medium',
            ownerAccountId: owner.accountId,
            ownerAgentId: owner.agentId,
            links: [
              { targetType: issueTargetType, targetId: target.id as string },
              { targetType: 'review', targetId: review.id as string },
            ],
          });
        }

        if (targetType === 'requirement' && approved) {
          const features = await client.query(
            `UPDATE features f SET status = 'ready_for_design', updated_at = now()
               FROM requirement_features rf
              WHERE rf.feature_id = f.id AND rf.requirement_id = $1 AND rf.deleted_at IS NULL
                AND f.deleted_at IS NULL AND f.status = 'draft'
              RETURNING f.id, f.title`,
            [target.id],
          );
          for (const feature of features.rows) {
            await writeTimeline(client, req.auth, {
              projectId: reviewRound.project_id,
              eventType: 'feature.status_changed',
              targetType: 'feature',
              targetId: feature.id,
              summary: `功能点「${feature.title}」状态：draft → ready_for_design`,
              payload: { fromStatus: 'draft', toStatus: 'ready_for_design', reason: 'requirement_approved' },
            });
          }
        }
        if (targetType === 'design_doc') {
          await recomputeUpstreamStatus(client, req.auth, { designDocId: target.id as string });
        } else if (targetType === 'task') {
          await recomputeUpstreamStatus(client, req.auth, { taskId: target.id as string });
        }
      }

      const closedRound = await closeReviewRound(client, reviewRound.id, body.status);
      return { ...toReview(review), reviewRound: toReviewRound(closedRound) };
    });
    res.status(201).json(result);
  }),
);

reviewRouter.get(
  '/review-rounds/current',
  h(async (req, res) => {
    const query = parseBody(
      z.object({
        targetType: targetTypeEnum,
        targetId: z.string().uuid(),
        targetStage: targetStageEnum.optional(),
      }),
      req.query,
    );
    if ((query.targetType === 'feature') !== Boolean(query.targetStage)) {
      throw Errors.validation('targetStage 仅用于且必须用于功能点阶段评审');
    }
    const reviewRound = await loadOpenReviewRound(
      getPool(),
      query.targetType,
      query.targetId,
      false,
      query.targetStage ?? null,
    );
    await assertProjectRole(getPool(), req.auth, reviewRound.project_id, 'read');
    res.json(toReviewRound(reviewRound));
  }),
);

reviewRouter.get(
  '/reviews',
  h(async (req, res) => {
    const targetType = typeof req.query.targetType === 'string' ? req.query.targetType : null;
    const targetId = typeof req.query.targetId === 'string' ? req.query.targetId : null;
    const targetStage = typeof req.query.targetStage === 'string'
      ? parseBody(targetStageEnum, req.query.targetStage)
      : null;
    if (!targetType || !targetId || !TARGET_TABLES[targetType]) {
      throw Errors.validation('缺少 targetType/targetId 查询参数');
    }
    if ((targetType === 'feature') !== Boolean(targetStage)) {
      throw Errors.validation('targetStage 仅用于且必须用于功能点阶段评审');
    }
    const target = await loadTarget(getPool(), targetType, targetId);
    await assertProjectRole(getPool(), req.auth, target.project_id, 'read');
    const p = parsePagination(req);
    const total = (
      await getPool().query(`SELECT count(*)::int AS n FROM reviews
        WHERE target_type = $1 AND target_id = $2 AND target_stage IS NOT DISTINCT FROM $3`, [
        targetType,
        targetId,
        targetStage,
      ])
    ).rows[0].n;
    const rows = await getPool().query(
      `SELECT * FROM reviews
        WHERE target_type = $1 AND target_id = $2 AND target_stage IS NOT DISTINCT FROM $3
        ORDER BY created_at DESC LIMIT $4 OFFSET $5`,
      [targetType, targetId, targetStage, p.pageSize, p.offset],
    );
    res.json(listResponse(rows.rows.map(toReview), total, p));
  }),
);
