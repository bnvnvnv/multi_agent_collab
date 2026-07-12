import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPool } from './db.js';
import { createTestApp, destroyTestApp, seedIds } from '../test/setup.js';

let projectId: string;
let accountId: string;
let apiKeyId: string;
let requirementId: string;
let requirementRevisionId: string;
let taskId: string;
let firstContractId: string;
let firstContractRevisionId: string;
let firstBaselineId: string;
let secondContractId: string;
let secondContractRevisionId: string;
let secondBaselineId: string;

const revisionRows: Array<{ table: string; id: string }> = [];

beforeAll(async () => {
  await createTestApp();
  ({ projectId, accountId, apiKeyId } = await seedIds());
  const pool = getPool();

  const requirement = (
    await pool.query(
      `INSERT INTO requirements (project_id, title, markdown, created_by_account_id, created_by_api_key_id)
       VALUES ($1, 'immutable requirement', '# requirement', $2, $3) RETURNING id`,
      [projectId, accountId, apiKeyId],
    )
  ).rows[0];
  requirementId = requirement.id;
  const requirementRevision = (
    await pool.query(
      `INSERT INTO requirement_versions
         (requirement_id, version, title, markdown_snapshot, created_by_account_id, created_by_api_key_id)
       VALUES ($1, 1, 'immutable requirement', '# requirement', $2, $3)
       RETURNING id, content_hash`,
      [requirementId, accountId, apiKeyId],
    )
  ).rows[0];
  requirementRevisionId = requirementRevision.id;
  revisionRows.push({ table: 'requirement_versions', id: requirementRevision.id });

  const feature = (
    await pool.query(
      `INSERT INTO features (project_id, title, markdown, created_by_account_id, created_by_api_key_id)
       VALUES ($1, 'immutable feature', '# feature', $2, $3) RETURNING id`,
      [projectId, accountId, apiKeyId],
    )
  ).rows[0];
  const featureRevision = (
    await pool.query(
      `INSERT INTO feature_versions
         (feature_id, version, title, markdown_snapshot, content_hash,
          created_by_account_id, created_by_api_key_id)
       VALUES ($1, 1, 'immutable feature', '# feature', $2, $3, $4)
       RETURNING id, content_hash`,
      [feature.id, `sha256:${'0'.repeat(64)}`, accountId, apiKeyId],
    )
  ).rows[0];
  expect(featureRevision.content_hash).not.toBe(`sha256:${'0'.repeat(64)}`);
  revisionRows.push({ table: 'feature_versions', id: featureRevision.id });

  const design = (
    await pool.query(
      `INSERT INTO design_docs (project_id, title, markdown, created_by_account_id, created_by_api_key_id)
       VALUES ($1, 'immutable design', '# design', $2, $3) RETURNING id`,
      [projectId, accountId, apiKeyId],
    )
  ).rows[0];
  const designRevision = (
    await pool.query(
      `INSERT INTO design_versions
         (design_doc_id, version, title_snapshot, summary_snapshot, markdown_snapshot,
          created_by_account_id, created_by_api_key_id)
       VALUES ($1, 1, 'immutable design', 'reviewable summary', '# design', $2, $3) RETURNING id`,
      [design.id, accountId, apiKeyId],
    )
  ).rows[0];
  revisionRows.push({ table: 'design_versions', id: designRevision.id });

  const firstContract = (
    await pool.query(
      `INSERT INTO contracts
         (project_id, contract_type, name, status, markdown, created_by_account_id, created_by_api_key_id)
       VALUES ($1, 'api', 'first immutable contract', 'frozen', '# contract one', $2, $3)
       RETURNING id`,
      [projectId, accountId, apiKeyId],
    )
  ).rows[0];
  firstContractId = firstContract.id;
  const firstContractRevision = (
    await pool.query(
      `INSERT INTO contract_versions
         (contract_id, version, status, name_snapshot, contract_type_snapshot, markdown_snapshot,
          created_by_account_id, created_by_api_key_id)
       VALUES ($1, 1, 'frozen', 'first immutable contract', 'api', '# contract one', $2, $3)
       RETURNING id, content_hash`,
      [firstContractId, accountId, apiKeyId],
    )
  ).rows[0];
  firstContractRevisionId = firstContractRevision.id;
  revisionRows.push({ table: 'contract_versions', id: firstContractRevision.id });

  const task = (
    await pool.query(
      `INSERT INTO tasks (project_id, title, markdown, created_by_account_id, created_by_api_key_id)
       VALUES ($1, 'immutable task', '# task', $2, $3) RETURNING id`,
      [projectId, accountId, apiKeyId],
    )
  ).rows[0];
  taskId = task.id;
  const taskRevision = (
    await pool.query(
      `INSERT INTO task_versions
         (task_id, version, markdown_snapshot, created_by_account_id, created_by_api_key_id)
       VALUES ($1, 1, '# task', $2, $3) RETURNING id`,
      [taskId, accountId, apiKeyId],
    )
  ).rows[0];
  revisionRows.push({ table: 'task_versions', id: taskRevision.id });

  const firstBaseline = (
    await pool.query(
      `INSERT INTO contract_baselines
         (contract_id, contract_version_id, baseline_number, content_hash, status,
          frozen_by_account_id, frozen_by_api_key_id)
       VALUES ($1, $2, 1, $3, 'active', $4, $5) RETURNING id`,
      [firstContractId, firstContractRevisionId, firstContractRevision.content_hash, accountId, apiKeyId],
    )
  ).rows[0];
  firstBaselineId = firstBaseline.id;
  await pool.query('UPDATE contracts SET active_baseline_id = $2 WHERE id = $1', [firstContractId, firstBaselineId]);
  await pool.query(
    `INSERT INTO task_contract_links (task_id, contract_id, baseline_id)
     VALUES ($1, $2, $3)`,
    [taskId, firstContractId, firstBaselineId],
  );

  const secondContract = (
    await pool.query(
      `INSERT INTO contracts
         (project_id, contract_type, name, status, markdown, created_by_account_id, created_by_api_key_id)
       VALUES ($1, 'data', 'second immutable contract', 'frozen', '# contract two', $2, $3)
       RETURNING id`,
      [projectId, accountId, apiKeyId],
    )
  ).rows[0];
  secondContractId = secondContract.id;
  const secondContractRevision = (
    await pool.query(
      `INSERT INTO contract_versions
         (contract_id, version, status, name_snapshot, contract_type_snapshot, markdown_snapshot,
          created_by_account_id, created_by_api_key_id)
       VALUES ($1, 1, 'frozen', 'second immutable contract', 'data', '# contract two', $2, $3)
       RETURNING id, content_hash`,
      [secondContractId, accountId, apiKeyId],
    )
  ).rows[0];
  secondContractRevisionId = secondContractRevision.id;
  const secondBaseline = (
    await pool.query(
      `INSERT INTO contract_baselines
         (contract_id, contract_version_id, baseline_number, content_hash, status,
          frozen_by_account_id, frozen_by_api_key_id)
       VALUES ($1, $2, 1, $3, 'active', $4, $5) RETURNING id`,
      [secondContractId, secondContractRevisionId, secondContractRevision.content_hash, accountId, apiKeyId],
    )
  ).rows[0];
  secondBaselineId = secondBaseline.id;
});

afterAll(async () => {
  await destroyTestApp();
});

describe('Phase 2 workflow evidence migration', () => {
  it('database generates SHA-256 hashes and rejects revision UPDATE/DELETE', async () => {
    const pool = getPool();
    const rows = (
      await pool.query(
        `SELECT content_hash FROM requirement_versions WHERE id = $1
         UNION ALL SELECT content_hash FROM feature_versions WHERE id = $2
         UNION ALL SELECT content_hash FROM design_versions WHERE id = $3
         UNION ALL SELECT content_hash FROM contract_versions WHERE id = $4
         UNION ALL SELECT content_hash FROM task_versions WHERE id = $5`,
        revisionRows.map((row) => row.id),
      )
    ).rows;
    expect(rows).toHaveLength(5);
    for (const row of rows) expect(row.content_hash).toMatch(/^sha256:[0-9a-f]{64}$/);

    for (const revision of revisionRows) {
      await expect(
        pool.query(`UPDATE ${revision.table} SET content_hash = content_hash WHERE id = $1`, [revision.id]),
      ).rejects.toThrow(`${revision.table} is append-only`);
      await expect(pool.query(`DELETE FROM ${revision.table} WHERE id = $1`, [revision.id])).rejects.toThrow(
        `${revision.table} is append-only`,
      );
    }
  });

  it('allows only one open review round per target and validates revision ownership', async () => {
    const pool = getPool();
    const first = (
      await pool.query(
        `INSERT INTO review_rounds
           (project_id, target_type, target_id, revision_id, revision_number, round_number,
            submitted_by_account_id, submitted_by_api_key_id)
         VALUES ($1, 'requirement', $2, $3, 1, 1, $4, $5) RETURNING id`,
        [projectId, requirementId, requirementRevisionId, accountId, apiKeyId],
      )
    ).rows[0];

    await expect(
      pool.query(
        `INSERT INTO review_rounds
           (project_id, target_type, target_id, revision_id, revision_number, round_number)
         VALUES ($1, 'requirement', $2, $3, 1, 2)`,
        [projectId, requirementId, requirementRevisionId],
      ),
    ).rejects.toThrow(/uq_review_rounds_open_target|duplicate key/i);

    await expect(
      pool.query(
        `INSERT INTO review_rounds
           (project_id, target_type, target_id, revision_id, revision_number, round_number)
         VALUES ($1, 'requirement', $2, $3, 1, 2)`,
        [projectId, requirementId, secondContractRevisionId],
      ),
    ).rejects.toThrow('review round revision does not match target/project');

    await pool.query(
      `UPDATE review_rounds SET status = 'approved', closed_at = now() WHERE id = $1`,
      [first.id],
    );
    const second = await pool.query(
      `INSERT INTO review_rounds
         (project_id, target_type, target_id, revision_id, revision_number, round_number)
       VALUES ($1, 'requirement', $2, $3, 1, 2) RETURNING id`,
      [projectId, requirementId, requirementRevisionId],
    );
    expect(second.rows).toHaveLength(1);
  });

  it('enforces baseline ownership, hash integrity, and immutable task bindings', async () => {
    const pool = getPool();
    const baseline = (
      await pool.query(
        `SELECT baseline.content_hash, revision.content_hash AS revision_hash
           FROM contract_baselines baseline
           JOIN contract_versions revision ON revision.id = baseline.contract_version_id
          WHERE baseline.id = $1`,
        [firstBaselineId],
      )
    ).rows[0];
    expect(baseline.content_hash).toBe(baseline.revision_hash);

    await expect(
      pool.query(
        `INSERT INTO contract_baselines
           (contract_id, contract_version_id, baseline_number, content_hash, status)
         VALUES ($1, $2, 2, $3, 'superseded')`,
        [firstContractId, secondContractRevisionId, `sha256:${'1'.repeat(64)}`],
      ),
    ).rejects.toThrow('contract baseline version does not belong to contract');

    await expect(
      pool.query('UPDATE contract_baselines SET content_hash = $2 WHERE id = $1', [
        firstBaselineId,
        `sha256:${'1'.repeat(64)}`,
      ]),
    ).rejects.toThrow('contract baseline is immutable');

    await expect(
      pool.query('UPDATE task_contract_links SET baseline_id = $2 WHERE task_id = $1', [taskId, secondBaselineId]),
    ).rejects.toThrow('task contract baseline binding is immutable');

    await expect(
      pool.query(
        `INSERT INTO task_contract_links (task_id, contract_id, baseline_id)
         VALUES ($1, $2, $3)`,
        [taskId, firstContractId, secondBaselineId],
      ),
    ).rejects.toThrow(/fk_task_contract_links_baseline|foreign key/i);

    const columns = (
      await pool.query(
        `SELECT column_name, is_nullable
           FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'task_contract_links'`,
      )
    ).rows;
    expect(columns).toContainEqual({ column_name: 'baseline_id', is_nullable: 'NO' });
    expect(columns.some((column) => column.column_name === 'contract_version')).toBe(false);
  });
});
