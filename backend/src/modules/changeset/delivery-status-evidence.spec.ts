import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool } from '../../database/db.js';
import { createTestApp, destroyTestApp, seedIds } from '../../test/setup.js';
import { requiredCaseLatestRuns } from './delivery-status.js';

let projectId: string;
let repositoryId: string;
let accountId: string;

beforeAll(async () => {
  await createTestApp();
  ({ projectId, repositoryId, accountId } = await seedIds());
});

afterAll(destroyTestApp);

describe('交付状态证据一致性', () => {
  it('required test 的状态与机器可信标记必须来自同一条最新 TestRun', async () => {
    const pool = getPool();
    const task = (
      await pool.query(
        `INSERT INTO tasks (project_id, title, status, goal, boundary_json, completion_criteria)
         VALUES ($1,'latest test evidence','testing','verify','{"inScope":["verify"]}','["verify"]') RETURNING *`,
        [projectId],
      )
    ).rows[0];
    const head = crypto.randomBytes(20).toString('hex');
    const base = crypto.randomBytes(20).toString('hex');
    const tree = crypto.randomBytes(20).toString('hex');
    const diffHash = `sha256:${crypto.randomBytes(32).toString('hex')}`;
    const verification = (
      await pool.query(
        `INSERT INTO git_verifications (
           repository_id, ref_name, target_ref_name, requested_base_commit_sha,
           requested_head_commit_sha, base_commit_sha, target_ref_commit_sha,
           head_commit_sha, tree_sha, diff_hash, status, baseline_policy,
           verifier_version, completed_at
         ) VALUES ($1,'refs/heads/evidence','refs/heads/main',$2,$3,$2,$2,$3,$4,$5,
                   'verified','target_ref_merge_base','delivery-evidence-spec',now()) RETURNING *`,
        [repositoryId, base, head, tree, diffHash],
      )
    ).rows[0];
    const changeset = (
      await pool.query(
        `INSERT INTO changesets (project_id, task_id, repository_id, git_verification_id, branch, status)
         VALUES ($1,$2,$3,$4,'evidence','submitted') RETURNING *`,
        [projectId, task.id, repositoryId, verification.id],
      )
    ).rows[0];
    const testCase = (
      await pool.query(
        `INSERT INTO test_cases (project_id, task_id, title, expected_result, execution_spec)
         VALUES ($1,$2,'machine required','passed','{"calls":[]}'::jsonb) RETURNING *`,
        [projectId, task.id],
      )
    ).rows[0];
    const runner = (
      await pool.query(
        `INSERT INTO trusted_runners (project_id, account_id, name, capabilities, created_by_account_id)
         VALUES ($1,$2,$3,ARRAY['acceptance'],$2) RETURNING *`,
        [projectId, accountId, `delivery-${crypto.randomUUID()}`],
      )
    ).rows[0];
    const signingKey = (
      await pool.query(
        `INSERT INTO runner_signing_keys
           (runner_id, key_id, public_key_pem, fingerprint, expires_at)
         VALUES ($1,$2,'test-public-key',$3,now() + interval '1 hour') RETURNING *`,
        [runner.id, `key-${crypto.randomUUID()}`, `sha256:${crypto.randomBytes(32).toString('hex')}`],
      )
    ).rows[0];
    const job = (
      await pool.query(
        `INSERT INTO runner_jobs (
           project_id, job_type, changeset_id, task_id, test_case_id, commit_sha,
           spec_json, spec_digest, status, result_status, created_at, completed_at
         ) VALUES ($1,'acceptance',$2,$3,$4,$5,'{}',$6,'completed','passed',
                   now() - interval '3 minutes',now() - interval '2 minutes') RETURNING *`,
        [
          projectId,
          changeset.id,
          task.id,
          testCase.id,
          head,
          `sha256:${crypto.randomBytes(32).toString('hex')}`,
        ],
      )
    ).rows[0];
    const attestation = (
      await pool.query(
        `INSERT INTO runner_attestations (
           job_id, runner_id, signing_key_id, payload_json, payload_hash, signature_base64
         ) VALUES ($1,$2,$3,'{}',$4,$5) RETURNING *`,
        [
          job.id,
          runner.id,
          signingKey.id,
          `sha256:${crypto.randomBytes(32).toString('hex')}`,
          crypto.randomBytes(48).toString('base64'),
        ],
      )
    ).rows[0];
    await pool.query('UPDATE runner_jobs SET attestation_id = $2 WHERE id = $1', [job.id, attestation.id]);
    await pool.query(
      `INSERT INTO test_runs (
         project_id, test_case_id, task_id, changeset_id, status, executed_commit_sha,
         attestation_id, trust_status, executed_at
       ) VALUES ($1,$2,$3,$4,'passed',$5,$6,'verified',now() - interval '1 minute')`,
      [projectId, testCase.id, task.id, changeset.id, head, attestation.id],
    );
    await pool.query(
      `INSERT INTO test_runs (project_id, test_case_id, task_id, changeset_id, status, executed_at)
       VALUES ($1,$2,$3,$4,'failed',now())`,
      [projectId, testCase.id, task.id, changeset.id],
    );

    const [latest] = await requiredCaseLatestRuns(pool, task.id, changeset.id);
    expect(latest).toMatchObject({ latest_status: 'failed', latest_machine: false });
  });
});
