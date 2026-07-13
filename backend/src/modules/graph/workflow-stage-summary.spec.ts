import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { Queryable } from '../../database/db.js';
import type { ProjectEntities } from './aggregate.js';
import { loadProjectWorkflowStageReviewSummaries } from './projection.js';
import { canonicalJson } from '../runner/runner-jobs.js';

const projectId = 'project-stage-summary';
const requirementId = 'requirement-stage-summary';

function entities(requirementVersion: number): ProjectEntities {
  return {
    requirements: new Map([[requirementId, { id: requirementId, version: requirementVersion }]]),
    features: new Map(),
    designs: new Map(),
    contracts: new Map(),
    tasks: new Map(),
    changesets: new Map(),
    issues: new Map(),
    requirementFeatures: [],
    featureDesigns: [],
    featureTasks: [],
    taskRequirements: [],
    issueLinks: [],
    taskDependencies: [],
    conflicts: [],
    activeWorkerClaims: [],
    colorOf: () => 'gray',
    aggOf: () => 'gray',
  };
}

function revision(
  id: string,
  stage: string,
  revisionNumber: number,
  basisReviewRoundId: string | null,
  snapshot?: Record<string, unknown>,
) {
  return {
    id,
    scope_type: 'requirement',
    scope_id: requirementId,
    stage,
    revision_number: revisionNumber,
    evidence_hash: snapshot
      ? `sha256:${createHash('sha256').update(canonicalJson(snapshot)).digest('hex')}`
      : `sha256:${'a'.repeat(64)}`,
    content_hash: `sha256:${'b'.repeat(64)}`,
    ...(snapshot ? { snapshot_json: snapshot } : {}),
    created_at: '2026-07-13T00:00:00.000Z',
    basis_review_round_id: basisReviewRoundId,
    ordinal: basisReviewRoundId ? 1 : null,
  };
}

function round(
  id: string,
  targetStage: string | null,
  revisionId: string,
  revisionNumber: number,
  roundNumber: number,
  status = 'approved',
) {
  return {
    id,
    target_type: 'requirement',
    target_id: requirementId,
    target_stage: targetStage,
    revision_id: revisionId,
    revision_number: revisionNumber,
    round_number: roundNumber,
    status,
    submitted_at: '2026-07-13T01:00:00.000Z',
    closed_at: status === 'open' ? null : '2026-07-13T02:00:00.000Z',
  };
}

function db(
  revisions: Array<Record<string, unknown>>,
  rounds: Array<Record<string, unknown>>,
  evidence: {
    native?: Array<Record<string, unknown>>;
    designFeatures?: Array<Record<string, unknown>>;
    designReadiness?: Array<Record<string, unknown>>;
  } = {},
): Queryable {
  return {
    query: async (sql: string) => {
      if (sql.includes('FROM workflow_stage_revisions')) return { rows: revisions } as never;
      if (sql.includes('SELECT id, target_type, target_id, target_stage')) return { rows: rounds } as never;
      if (sql.includes("SELECT 'requirement'::text AS scope_type")) return { rows: evidence.native ?? [] } as never;
      if (sql.includes('feature.version AS feature_version')) return { rows: evidence.designFeatures ?? [] } as never;
      if (sql.includes('COALESCE(bool_or(design.status')) {
        return {
          rows: evidence.designReadiness ?? [{
            requirement_id: requirementId,
            feature_id: 'feature-ready',
            acceptance_criteria_ids: ['criterion-ready'],
            has_frozen_design: true,
            has_frozen_contract: true,
          }],
        } as never;
      }
      return { rows: [] } as never;
    },
  } as Queryable;
}

const baseRevisions = [
  revision('revision-design-1', 'design', 1, 'round-analysis-1'),
  revision('revision-split-1', 'split', 1, 'round-design-1'),
];
const baseRounds = [
  round('round-analysis-1', null, 'requirement-version-2', 2, 1),
  round('round-design-1', 'design', 'revision-design-1', 1, 1),
  round('round-split-1', 'split', 'revision-split-1', 1, 1),
];

describe('project workflow stage summary loader', () => {
  it('keeps a stage approval current only while every immutable predecessor basis is current', async () => {
    const result = await loadProjectWorkflowStageReviewSummaries(
      db(baseRevisions, baseRounds),
      projectId,
      entities(2),
    );

    expect(result.get(`requirement:${requirementId}`)).toMatchObject({
      design: { effectiveStatus: 'approved', isCurrent: true },
      split: { effectiveStatus: 'approved', isCurrent: true },
    });
  });

  it('cascades a Requirement revision change through design and split approvals', async () => {
    const result = await loadProjectWorkflowStageReviewSummaries(
      db(baseRevisions, baseRounds),
      projectId,
      entities(3),
    );
    const value = result.get(`requirement:${requirementId}`)!;

    expect(value.design).toMatchObject({
      latestStatus: 'approved',
      effectiveStatus: 'stale',
      isCurrent: false,
      invalidReason: { code: 'PREDECESSOR_REVIEW_STALE' },
    });
    expect(value.split).toMatchObject({
      latestStatus: 'approved',
      effectiveStatus: 'stale',
      isCurrent: false,
      invalidReason: { code: 'PREDECESSOR_REVIEW_STALE' },
    });
  });

  it('does not reuse an approval when a newer stage Revision has not been reviewed', async () => {
    const result = await loadProjectWorkflowStageReviewSummaries(
      db([
        ...baseRevisions,
        revision('revision-design-2', 'design', 2, 'round-analysis-1'),
      ], baseRounds),
      projectId,
      entities(2),
    );
    const design = result.get(`requirement:${requirementId}`)!.design;

    expect(design).toMatchObject({
      revisionId: 'revision-design-2',
      revisionNumber: 2,
      latestStatus: 'approved',
      effectiveStatus: null,
      isCurrent: false,
      invalidReason: { code: 'WORKFLOW_STAGE_REVISION_UNREVIEWED' },
    });
  });

  it('marks an approved stage stale after its evidence snapshot drifts', async () => {
    const nativeRevision = {
      id: 'native-revision-1',
      version: 1,
      contentHash: `sha256:${'c'.repeat(64)}`,
    };
    const approvedSnapshot = {
      scopeType: 'requirement',
      scopeId: requirementId,
      stage: 'design',
      nativeRevision,
      features: [],
      designs: [],
      contracts: [],
    };
    const revisions = [revision(
      'revision-design-evidence',
      'design',
      1,
      'round-analysis-evidence',
      approvedSnapshot,
    )];
    const rounds = [
      round('round-analysis-evidence', null, 'native-revision-1', 1, 1),
      round('round-design-evidence', 'design', 'revision-design-evidence', 1, 1),
    ];
    const native = [{
      scope_type: 'requirement', scope_id: requirementId, version: 1,
      revision_id: nativeRevision.id, content_hash: nativeRevision.contentHash,
    }];

    const before = await loadProjectWorkflowStageReviewSummaries(
      db(revisions, rounds, { native }), projectId, entities(1),
    );
    expect(before.get(`requirement:${requirementId}`)!.design).toMatchObject({
      effectiveStatus: 'approved', isCurrent: true,
    });

    const after = await loadProjectWorkflowStageReviewSummaries(
      db(revisions, rounds, {
        native,
        designFeatures: [{
          requirement_id: requirementId,
          feature_id: 'feature-added-after-approval',
          feature_version: 1,
          revision_id: 'feature-revision-1',
          content_hash: `sha256:${'d'.repeat(64)}`,
          acceptance_criteria_ids: [],
        }],
      }),
      projectId,
      entities(1),
    );
    expect(after.get(`requirement:${requirementId}`)!.design).toMatchObject({
      latestStatus: 'approved',
      effectiveStatus: 'stale',
      isCurrent: false,
      invalidReason: { code: 'STAGE_EVIDENCE_STALE' },
    });
  });
});
