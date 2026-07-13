import type pg from 'pg';
import type { AuthContext } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';

export type ReviewRoundTarget = 'requirement' | 'feature' | 'design_doc' | 'contract' | 'task' | 'changeset';
export type ReviewTargetStage =
  | 'analysis' | 'design' | 'split'
  | 'feature' | 'development' | 'verification' | 'acceptance';

interface RevisionMapping {
  table: string;
  parentColumn: string;
}

const REVISION_TABLES: Record<Exclude<ReviewRoundTarget, 'changeset' | 'feature'>, RevisionMapping> = {
  requirement: { table: 'requirement_versions', parentColumn: 'requirement_id' },
  design_doc: { table: 'design_versions', parentColumn: 'design_doc_id' },
  contract: { table: 'contract_versions', parentColumn: 'contract_id' },
  task: { table: 'task_versions', parentColumn: 'task_id' },
};

export function toReviewRound(row: Record<string, unknown>) {
  const remediationIssueIds = Array.isArray(row.remediation_issue_ids)
    ? row.remediation_issue_ids.map(String)
    : [];
  return {
    id: row.id,
    projectId: row.project_id,
    targetType: row.target_type,
    targetId: row.target_id,
    targetStage: row.target_stage ?? null,
    revisionId: row.revision_id,
    revisionNumber: row.revision_number,
    roundNumber: row.round_number,
    status: row.status,
    submittedAt: row.submitted_at,
    closedAt: row.closed_at ?? null,
    remediationIssueIds,
    remediationIssueCount: remediationIssueIds.length,
    pendingRemediationCount: Number(row.pending_remediation_count ?? 0),
  };
}

async function withRemediationSummary(
  db: pg.Pool | pg.PoolClient,
  row: Record<string, any>,
): Promise<Record<string, any>> {
  const summary = (
    await db.query(
      `SELECT COALESCE(array_agg(remediation.issue_id ORDER BY remediation.issue_id), ARRAY[]::uuid[]) AS issue_ids,
              count(*) FILTER (WHERE issue.status IN ('open','fixing'))::int AS pending_count
         FROM review_round_issue_remediations remediation
         JOIN issues issue ON issue.id = remediation.issue_id
        WHERE remediation.review_round_id = $1`,
      [row.id],
    )
  ).rows[0];
  return {
    ...row,
    remediation_issue_ids: summary?.issue_ids ?? [],
    pending_remediation_count: summary?.pending_count ?? 0,
  };
}

async function resolveRevision(
  client: pg.PoolClient,
  targetType: ReviewRoundTarget,
  targetId: string,
  revisionNumber: number,
  targetStage?: ReviewTargetStage,
): Promise<string> {
  if (targetType === 'changeset') {
    if (revisionNumber !== 1) throw Errors.versionConflict(revisionNumber, 1);
    const changeset = (await client.query('SELECT id FROM changesets WHERE id = $1', [targetId])).rows[0];
    if (!changeset) throw Errors.notFound('ChangeSet', targetId);
    return changeset.id as string;
  }
  if (targetType === 'feature') {
    if (!targetStage) throw Errors.validation('功能点阶段评审缺少 targetStage');
    const revision = (
      await client.query(
        `SELECT id FROM feature_stage_revisions
          WHERE feature_id = $1 AND stage = $2 AND revision_number = $3`,
        [targetId, targetStage, revisionNumber],
      )
    ).rows[0];
    if (!revision) {
      throw Errors.conflict('REVISION_NOT_FOUND', '功能点阶段评审的不可变 Revision 不存在', {
        targetType,
        targetId,
        targetStage,
        revisionNumber,
      });
    }
    return revision.id as string;
  }
  if ((targetType === 'requirement' || targetType === 'task') && targetStage) {
    const revision = (
      await client.query(
        `SELECT id FROM workflow_stage_revisions
          WHERE scope_type = $1 AND scope_id = $2 AND stage = $3 AND revision_number = $4`,
        [targetType, targetId, targetStage, revisionNumber],
      )
    ).rows[0];
    if (!revision) {
      throw Errors.conflict('REVISION_NOT_FOUND', '工作流阶段的不可变 Revision 不存在', {
        targetType, targetId, targetStage, revisionNumber,
      });
    }
    return revision.id as string;
  }
  const mapping = REVISION_TABLES[targetType];
  const revision = (
    await client.query(
      `SELECT id FROM ${mapping.table} WHERE ${mapping.parentColumn} = $1 AND version = $2`,
      [targetId, revisionNumber],
    )
  ).rows[0];
  if (!revision) {
    throw Errors.conflict('REVISION_NOT_FOUND', '评审目标的不可变 Revision 不存在', {
      targetType, targetId, revisionNumber,
    });
  }
  return revision.id as string;
}

async function revisionContentHash(
  client: pg.PoolClient,
  targetType: Exclude<ReviewRoundTarget, 'changeset' | 'feature'>,
  targetId: string,
  revisionNumber: number,
): Promise<string> {
  const mapping = REVISION_TABLES[targetType];
  const row = (
    await client.query(
      `SELECT content_hash FROM ${mapping.table} WHERE ${mapping.parentColumn} = $1 AND version = $2`,
      [targetId, revisionNumber],
    )
  ).rows[0];
  if (!row?.content_hash) {
    throw Errors.conflict('REVISION_NOT_FOUND', '评审整改 Revision 缺少不可变内容哈希', {
      targetType,
      targetId,
      revisionNumber,
    });
  }
  return row.content_hash as string;
}

/** 在目标行已 FOR UPDATE 的事务中，为当前不可变 Revision 开启新一轮评审。 */
export async function openReviewRound(
  client: pg.PoolClient,
  auth: AuthContext,
  input: {
    projectId: string;
    targetType: ReviewRoundTarget;
    targetId: string;
    targetStage?: ReviewTargetStage;
    revisionNumber: number;
  },
) {
  if (input.targetType === 'changeset') {
    throw Errors.conflict(
      'CHANGESET_REVIEW_RETIRED',
      'ChangeSet 是代码证据，代码审核必须使用 Task development 阶段评审',
      { changesetId: input.targetId, targetStage: 'development' },
    );
  }
  const existing = (
    await client.query(
      `SELECT * FROM review_rounds
        WHERE target_type = $1 AND target_id = $2
          AND target_stage IS NOT DISTINCT FROM $3 AND status = 'open'
        FOR UPDATE`,
      [input.targetType, input.targetId, input.targetStage ?? null],
    )
  ).rows[0];
  if (existing) {
    throw Errors.conflict('REVIEW_ROUND_OPEN', '目标已有进行中的评审轮次', {
      reviewRoundId: existing.id,
      revisionNumber: existing.revision_number,
      roundNumber: existing.round_number,
    });
  }
  const stageAllowed = input.targetType === 'feature'
    ? ['feature', 'design', 'development', 'verification', 'acceptance'].includes(input.targetStage ?? '')
    : input.targetType === 'requirement'
      ? !input.targetStage || ['analysis', 'design', 'split'].includes(input.targetStage)
      : input.targetType === 'task'
        ? !input.targetStage || ['development', 'verification', 'acceptance'].includes(input.targetStage)
        : !input.targetStage;
  if (!stageAllowed) {
    throw Errors.validation('targetStage 与评审目标类型不匹配', {
      targetType: input.targetType,
      targetStage: input.targetStage ?? null,
    });
  }
  const revisionId = await resolveRevision(
    client,
    input.targetType,
    input.targetId,
    input.revisionNumber,
    input.targetStage,
  );
  const roundNumber = (
    await client.query(
      `SELECT COALESCE(max(round_number), 0)::int + 1 AS next
         FROM review_rounds
        WHERE target_type = $1 AND target_id = $2 AND target_stage IS NOT DISTINCT FROM $3`,
      [input.targetType, input.targetId, input.targetStage ?? null],
    )
  ).rows[0].next as number;
  const row = (
    await client.query(
      `INSERT INTO review_rounds
         (project_id, target_type, target_id, target_stage, revision_id, revision_number, round_number,
          submitted_by_account_id, submitted_by_api_key_id, submitted_by_agent_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING *`,
      [
        input.projectId, input.targetType, input.targetId, input.targetStage ?? null,
        revisionId, input.revisionNumber, roundNumber,
        auth.accountId, auth.apiKeyId, auth.agentId,
      ],
    )
  ).rows[0];
  if (input.targetType !== 'feature' && !input.targetStage) {
    const unresolvedAtCurrentRevision = await client.query(
      `SELECT issue.id
         FROM issues issue
         JOIN reviews source_review
           ON issue.source_type = 'review' AND source_review.id = issue.source_id
        WHERE issue.project_id = $1 AND issue.status IN ('open','fixing')
          AND source_review.target_type = $2 AND source_review.target_id = $3
          AND source_review.status IN ('changes_requested','rejected')
          AND source_review.target_version >= $4
        FOR UPDATE OF issue`,
      [input.projectId, input.targetType, input.targetId, input.revisionNumber],
    );
    if (unresolvedAtCurrentRevision.rows.length > 0) {
      throw Errors.conflict(
        'REVIEW_REMEDIATION_REVISION_REQUIRED',
        '评审打回后必须创建更新的不可变 Revision 才能重新提交',
        { issueIds: unresolvedAtCurrentRevision.rows.map((issue) => issue.id), revisionNumber: input.revisionNumber },
      );
    }
    const contentHash = await revisionContentHash(client, input.targetType, input.targetId, input.revisionNumber);
    await client.query(
      `INSERT INTO review_round_issue_remediations
         (project_id, review_round_id, issue_id, source_review_id, target_type, target_id,
          source_revision_id, remediation_revision_id, remediation_revision_number, remediation_content_hash)
       SELECT $1, $2, issue.id, source_review.id, $3, $4,
              source_round.revision_id, $5, $6, $7
         FROM issues issue
         JOIN reviews source_review
           ON issue.source_type = 'review' AND source_review.id = issue.source_id
         JOIN review_rounds source_round ON source_round.id = source_review.review_round_id
        WHERE issue.project_id = $1 AND issue.status IN ('open','fixing')
          AND source_review.target_type = $3 AND source_review.target_id = $4
          AND source_review.status IN ('changes_requested','rejected')
          AND source_review.target_version < $6
          AND EXISTS (
              SELECT 1 FROM issue_links target_link
               WHERE target_link.issue_id = issue.id AND target_link.deleted_at IS NULL
                 AND target_link.target_type = $3 AND target_link.target_id = $4
          )
       ON CONFLICT (review_round_id, issue_id) DO NOTHING`,
      [input.projectId, row.id, input.targetType, input.targetId, revisionId, input.revisionNumber, contentHash],
    );
  }
  return withRemediationSummary(client, row);
}

export async function loadReviewRound(
  db: pg.Pool | pg.PoolClient,
  reviewRoundId: string,
  forUpdate = false,
) {
  const row = (
    await db.query(`SELECT * FROM review_rounds WHERE id = $1${forUpdate ? ' FOR UPDATE' : ''}`, [reviewRoundId])
  ).rows[0];
  if (!row) throw Errors.notFound('评审轮次', reviewRoundId);
  return withRemediationSummary(db, row);
}

export async function loadOpenReviewRound(
  db: pg.Pool | pg.PoolClient,
  targetType: ReviewRoundTarget,
  targetId: string,
  forUpdate = false,
  targetStage: ReviewTargetStage | null = null,
) {
  const row = (
    await db.query(
      `SELECT * FROM review_rounds
        WHERE target_type = $1 AND target_id = $2
          AND target_stage IS NOT DISTINCT FROM $3 AND status = 'open'
        ${forUpdate ? 'FOR UPDATE' : ''}`,
      [targetType, targetId, targetStage],
    )
  ).rows[0];
  if (!row) throw Errors.invalidState('目标没有进行中的评审轮次', { targetType, targetId, targetStage });
  return withRemediationSummary(db, row);
}

export async function closeReviewRound(
  client: pg.PoolClient,
  reviewRoundId: string,
  status: 'approved' | 'changes_requested' | 'rejected',
) {
  const row = (
    await client.query(
      `UPDATE review_rounds SET status = $2, closed_at = now()
        WHERE id = $1 AND status = 'open'
        RETURNING *`,
      [reviewRoundId, status],
    )
  ).rows[0];
  if (!row) throw Errors.invalidState('评审轮次已经结束', { reviewRoundId });
  return withRemediationSummary(client, row);
}
