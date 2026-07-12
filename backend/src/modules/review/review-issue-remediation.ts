import type pg from 'pg';
import type { AuthContext } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { writeTimeline } from '../../common/infra.js';
import { assertTransition } from '../../common/state-machine.js';
import type { ReviewRoundTarget } from './review-rounds.js';

const VERSIONED_TARGETS = ['requirement', 'design_doc', 'contract', 'task'] as const;
type VersionedReviewTarget = (typeof VERSIONED_TARGETS)[number];

const REVISION_TABLES: Record<VersionedReviewTarget, { table: string; parentColumn: string }> = {
  requirement: { table: 'requirement_versions', parentColumn: 'requirement_id' },
  design_doc: { table: 'design_versions', parentColumn: 'design_doc_id' },
  contract: { table: 'contract_versions', parentColumn: 'contract_id' },
  task: { table: 'task_versions', parentColumn: 'task_id' },
};

function isVersionedTarget(value: ReviewRoundTarget): value is VersionedReviewTarget {
  return VERSIONED_TARGETS.includes(value as VersionedReviewTarget);
}

export async function closeApprovedReviewRemediations(
  client: pg.PoolClient,
  auth: AuthContext,
  reviewRound: Record<string, unknown>,
  review: Record<string, unknown>,
): Promise<string[]> {
  const targetType = reviewRound.target_type as ReviewRoundTarget;
  if (!isVersionedTarget(targetType)) return [];

  const remediationRows = (
    await client.query(
      `SELECT remediation.*, issue.status AS issue_status, issue.title AS issue_title,
              issue.project_id AS issue_project_id, issue.source_type AS issue_source_type,
              issue.source_id AS issue_source_id,
              source_review.status AS source_review_status,
              source_review.target_type AS source_target_type,
              source_review.target_id AS source_target_id,
              source_review.target_version AS source_target_version
         FROM review_round_issue_remediations remediation
         JOIN issues issue ON issue.id = remediation.issue_id
         JOIN reviews source_review ON source_review.id = remediation.source_review_id
        WHERE remediation.review_round_id = $1
        ORDER BY remediation.issue_id
        FOR UPDATE OF issue`,
      [reviewRound.id],
    )
  ).rows;
  const eligibleRows = (
    await client.query(
      `SELECT issue.id
         FROM issues issue
         JOIN reviews source_review
           ON issue.source_type = 'review' AND source_review.id = issue.source_id
        WHERE issue.project_id = $1 AND issue.status IN ('open','fixing')
          AND source_review.target_type = $2 AND source_review.target_id = $3
          AND source_review.status IN ('changes_requested','rejected')
          AND source_review.target_version < $4
          AND EXISTS (
              SELECT 1 FROM issue_links target_link
               WHERE target_link.issue_id = issue.id AND target_link.deleted_at IS NULL
                 AND target_link.target_type = $2 AND target_link.target_id = $3
          )
        ORDER BY issue.id
        FOR UPDATE OF issue`,
      [reviewRound.project_id, targetType, reviewRound.target_id, reviewRound.revision_number],
    )
  ).rows;
  const boundIds = remediationRows.map((row) => String(row.issue_id));
  const eligibleIds = eligibleRows.map((row) => String(row.id));
  if (boundIds.length !== eligibleIds.length || boundIds.some((id, index) => id !== eligibleIds[index])) {
    throw Errors.conflict('REVIEW_REMEDIATION_SET_STALE', '评审轮次固化的整改 Issue 集合已变化，不能批准', {
      reviewRoundId: reviewRound.id,
      boundIssueIds: boundIds,
      currentIssueIds: eligibleIds,
    });
  }
  if (remediationRows.length === 0) return [];

  const revisionDef = REVISION_TABLES[targetType];
  const revision = (
    await client.query(
      `SELECT id, version, content_hash FROM ${revisionDef.table}
        WHERE id = $1 AND ${revisionDef.parentColumn} = $2`,
      [reviewRound.revision_id, reviewRound.target_id],
    )
  ).rows[0];
  if (
    !revision
    || revision.version !== reviewRound.revision_number
    || remediationRows.some((row) => (
      row.project_id !== reviewRound.project_id
      || row.target_type !== targetType
      || row.target_id !== reviewRound.target_id
      || row.remediation_revision_id !== revision.id
      || row.remediation_revision_number !== revision.version
      || row.remediation_content_hash !== revision.content_hash
      || row.issue_project_id !== reviewRound.project_id
      || row.issue_source_type !== 'review'
      || row.issue_source_id !== row.source_review_id
      || !['open', 'fixing'].includes(row.issue_status)
      || !['changes_requested', 'rejected'].includes(row.source_review_status)
      || row.source_target_type !== targetType
      || row.source_target_id !== reviewRound.target_id
      || Number(row.source_target_version) >= Number(reviewRound.revision_number)
    ))
  ) {
    throw Errors.conflict('REVIEW_REMEDIATION_EVIDENCE_STALE', '评审整改 Revision、Issue 或来源 Review 已漂移', {
      reviewRoundId: reviewRound.id,
      revisionId: reviewRound.revision_id,
    });
  }

  for (const remediation of remediationRows) {
    const resolved = assertTransition('issue', remediation.issue_status, 'resolve');
    const verified = assertTransition('issue', resolved, 'verify_pass');
    const closed = assertTransition('issue', verified, 'close');
    const evidenceRefs = [{ type: 'review', id: review.id }];
    const resolutionNumber = (
      await client.query(
        'SELECT COALESCE(max(resolution_number), 0)::int + 1 AS next FROM issue_resolutions WHERE issue_id = $1',
        [remediation.issue_id],
      )
    ).rows[0].next as number;
    const resolution = (
      await client.query(
        `INSERT INTO issue_resolutions
           (issue_id, resolution_number, resolution, evidence_refs,
            resolved_by_account_id, resolved_by_api_key_id, resolved_by_agent_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
        [
          remediation.issue_id,
          resolutionNumber,
          `Revision v${revision.version} 已修订并提交独立评审`,
          JSON.stringify(evidenceRefs),
          reviewRound.submitted_by_account_id,
          reviewRound.submitted_by_api_key_id,
          reviewRound.submitted_by_agent_id,
        ],
      )
    ).rows[0];
    const verification = (
      await client.query(
        `INSERT INTO issue_verifications
           (issue_id, resolution_id, verdict, note, evidence_refs,
            verified_by_account_id, verified_by_api_key_id, verified_by_agent_id)
         VALUES ($1,$2,'passed',$3,$4,$5,$6,$7) RETURNING *`,
        [
          remediation.issue_id,
          resolution.id,
          `Review ${review.id} 已批准整改 Revision v${revision.version}`,
          JSON.stringify(evidenceRefs),
          review.reviewed_by_account_id,
          review.reviewed_by_api_key_id,
          review.reviewed_by_agent_id,
        ],
      )
    ).rows[0];
    await client.query(
      `INSERT INTO issue_verification_evidences
         (verification_id, evidence_type, evidence_id, evidence_hash)
       VALUES ($1,'review',$2,$3)`,
      [verification.id, review.id, revision.content_hash],
    );
    await client.query(
      `UPDATE issues SET status = $2, current_resolution_id = $3, closed_at = now(), updated_at = now()
        WHERE id = $1`,
      [remediation.issue_id, closed, resolution.id],
    );

    const commonPayload = {
      reviewRoundId: reviewRound.id,
      reviewId: review.id,
      revisionId: revision.id,
      revisionNumber: revision.version,
      contentHash: revision.content_hash,
      remediationId: remediation.id,
      resolutionId: resolution.id,
      verificationId: verification.id,
    };
    await writeTimeline(client, auth, {
      projectId: reviewRound.project_id as string,
      eventType: 'issue.resolved',
      targetType: 'issue',
      targetId: remediation.issue_id,
      summary: `Issue「${remediation.issue_title}」已由 Revision v${revision.version} 整改`,
      payload: { ...commonPayload, transitionOrder: 1, fromStatus: remediation.issue_status, toStatus: resolved },
    });
    await writeTimeline(client, auth, {
      projectId: reviewRound.project_id as string,
      eventType: 'issue.verified',
      targetType: 'issue',
      targetId: remediation.issue_id,
      summary: `Issue「${remediation.issue_title}」已通过独立评审验证`,
      payload: { ...commonPayload, transitionOrder: 2, fromStatus: resolved, toStatus: verified, passed: true },
    });
    await writeTimeline(client, auth, {
      projectId: reviewRound.project_id as string,
      eventType: 'issue.closed',
      targetType: 'issue',
      targetId: remediation.issue_id,
      summary: `Issue「${remediation.issue_title}」随整改评审通过关闭`,
      payload: { ...commonPayload, transitionOrder: 3, fromStatus: verified, toStatus: closed },
    });
  }
  return boundIds;
}
