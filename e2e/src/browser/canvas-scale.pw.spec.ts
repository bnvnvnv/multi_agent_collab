import pg from 'pg';
import { expect, test, type Response } from '@playwright/test';
import { BROWSER_DATABASE_URL } from './config.js';
import {
  apiCall,
  createProject,
  getNodeTransform,
  login,
  registerHuman,
} from './fixtures.js';

interface CanvasPayload {
  projectionRevision: number;
  pageInfo: { total: number; returned: number; hasMore: boolean; nextLimit: number | null };
  nodes: Array<{ id: string; entityType: string; entityId: string }>;
  edges: Array<{
    id: string;
    sourceNodeId: string;
    targetNodeId: string;
    relationType?: string;
  }>;
}

async function canvasPayload(response: Response): Promise<CanvasPayload> {
  if (!response.ok()) {
    throw new Error(`Canvas request ${response.status()}: ${await response.text()}`);
  }
  const envelope = await response.json() as { success?: boolean; data?: CanvasPayload } & CanvasPayload;
  return envelope.success === true ? envelope.data! : envelope;
}

function isCanvasResponse(
  response: Response,
  expected: { nodeLimit: string; focusEntityId?: string },
): boolean {
  if (response.request().method() !== 'GET') return false;
  const url = new URL(response.url());
  if (!url.pathname.endsWith('/api/v1/canvas')) return false;
  if (url.searchParams.get('nodeLimit') !== expected.nodeLimit) return false;
  return expected.focusEntityId === undefined
    ? !url.searchParams.has('focusEntityId')
    : url.searchParams.get('focusEntityId') === expected.focusEntityId;
}

function expectUniqueWindow(payload: CanvasPayload): void {
  const nodeIds = new Set(payload.nodes.map((node) => node.id));
  const entityRefs = new Set(payload.nodes.map((node) => `${node.entityType}:${node.entityId}`));
  expect(nodeIds.size).toBe(payload.nodes.length);
  expect(entityRefs.size).toBe(payload.nodes.length);

  const edgeIds = new Set(payload.edges.map((edge) => edge.id));
  const edgeRefs = new Set(
    payload.edges.map((edge) => `${edge.sourceNodeId}:${edge.targetNodeId}:${edge.relationType ?? ''}`),
  );
  expect(edgeIds.size).toBe(payload.edges.length);
  expect(edgeRefs.size).toBe(payload.edges.length);
  for (const edge of payload.edges) {
    expect(nodeIds.has(edge.sourceNodeId)).toBe(true);
    expect(nodeIds.has(edge.targetNodeId)).toBe(true);
  }
}

async function seedScaleGraph(
  projectId: string,
  accountId: string,
): Promise<Array<{ id: string }>> {
  const client = new pg.Client({ connectionString: BROWSER_DATABASE_URL });
  await client.connect();
  try {
    await client.query('BEGIN');
    const requirementRows = await client.query<{ id: string }>(
      `WITH inserted AS (
         INSERT INTO requirements
           (project_id, title, markdown, structured_json, created_by_account_id, created_at, updated_at)
         SELECT $1,
                'Scale requirement ' || lpad(ordinal::text, 3, '0'),
                '# Scale requirement ' || ordinal,
                jsonb_build_object('scaleSequence', ordinal),
                $2,
                now() + ordinal * interval '1 millisecond',
                now() + ordinal * interval '1 millisecond'
         FROM generate_series(1, 304) ordinal
         RETURNING id, title, summary, markdown, structured_json, version, created_by_account_id
       ), versioned AS (
         INSERT INTO requirement_versions
           (requirement_id, version, title, summary, markdown_snapshot, structured_json_snapshot,
            change_summary, created_by_account_id)
         SELECT id, version, title, summary, markdown, structured_json, 'canvas scale fixture', created_by_account_id
         FROM inserted
         RETURNING requirement_id
       )
       SELECT requirement_id AS id FROM versioned`,
      [projectId, accountId],
    );
    const requirements = requirementRows.rows;
    await client.query(
      `INSERT INTO project_graph_revisions (project_id, revision)
       VALUES ($1, 1)
       ON CONFLICT (project_id) DO UPDATE
         SET revision = project_graph_revisions.revision + 1, updated_at = now()`,
      [projectId],
    );
    await client.query('COMMIT');
    return requirements;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    await client.end();
  }
}

test('large canvas keeps a bounded stable window and focuses a node beyond the first 300', async ({ page }) => {
  test.setTimeout(240_000);
  // Hundreds of independent office scenes are a pagination stress case, not an animation test.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const owner = await registerHuman('browser-canvas-scale');
  const project = await createProject(owner, 'browser-canvas-scale');
  const requirements = await seedScaleGraph(project.id, owner.accountId);

  const initial = await apiCall<CanvasPayload>('GET', `/canvas?projectId=${project.id}`, { actor: owner });
  const total = initial.pageInfo.total;
  expect(total).toBeGreaterThan(300);
  expect(total).toBe(requirements.length);
  expect(initial.pageInfo).toMatchObject({ returned: 300, hasMore: true });
  expect(initial.pageInfo.nextLimit).toBe(total);
  const expandedLimit = initial.pageInfo.nextLimit!;
  expect(initial.projectionRevision).toBeGreaterThan(0);
  expectUniqueWindow(initial);
  const initialEntityIds = new Set(initial.nodes.map((node) => node.entityId));
  const focusRequirement = requirements.find((requirement) => !initialEntityIds.has(requirement.id));
  expect(focusRequirement).toBeTruthy();

  await login(page, owner, project.id);
  const firstWindowResponse = page.waitForResponse((response) => isCanvasResponse(response, { nodeLimit: '300' }));
  await page.goto('/#/graph');
  expectUniqueWindow(await canvasPayload(await firstWindowResponse));
  await expect(page.getByTestId('canvas-window-count')).toHaveText(`显示 300 / ${total}`);

  // Enter from another route to cover first-mount query hydration before focus swaps the omitted node in.
  await page.goto('/#/requirements');
  const focusedResponse = page.waitForResponse((response) => isCanvasResponse(response, {
    nodeLimit: '300',
    focusEntityId: focusRequirement!.id,
  }));
  await page.goto(`/#/graph?e=${encodeURIComponent(`requirement:${focusRequirement!.id}`)}`);
  const focused = await canvasPayload(await focusedResponse);
  expect(focused.pageInfo).toMatchObject({ total, returned: 300, hasMore: true, nextLimit: expandedLimit });
  expect(focused.nodes.some((node) => node.entityId === focusRequirement!.id)).toBe(true);
  expectUniqueWindow(focused);

  const targetTestId = `canvas-node-requirement_analysis_phase-${focusRequirement!.id}`;
  const target = page.getByTestId(targetTestId);
  await expect(target).toBeVisible();
  await expect(target).toBeInViewport();
  await target.click();
  await expect(target).toHaveClass(/is-selected/);

  const box = await target.boundingBox();
  expect(box).not.toBeNull();
  const moveResponse = page.waitForResponse((response) => (
    response.request().method() === 'PATCH'
    && response.url().includes('/api/v1/canvas/nodes/')
    && response.ok()
  ));
  await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
  await page.mouse.down();
  await page.mouse.move(box!.x + box!.width / 2 + 96, box!.y + box!.height / 2 + 54, { steps: 8 });
  await page.mouse.up();
  await moveResponse;
  const movedTransform = await getNodeTransform(page, targetTestId);

  const focusedExpandedResponse = page.waitForResponse((response) => isCanvasResponse(response, {
    nodeLimit: String(expandedLimit),
    focusEntityId: focusRequirement!.id,
  }));
  await page.getByTestId('canvas-load-more').click();
  const focusedExpanded = await canvasPayload(await focusedExpandedResponse);
  expect(focusedExpanded.pageInfo).toEqual({ total, returned: total, hasMore: false, nextLimit: null });
  expect(focusedExpanded.edges).toHaveLength(0);
  expectUniqueWindow(focusedExpanded);
  await expect(page.getByTestId('canvas-window-count')).toHaveText(`显示 ${total} / ${total}`);
  await expect(page.getByTestId('canvas-load-more')).toHaveCount(0);
  await expect.poll(() => page.locator('.react-flow__node').count()).toBeLessThan(total);
  expect(await page.locator('.react-flow__node').count()).toBeGreaterThan(0);
  await expect(target).toBeVisible();
  await expect(target).toBeInViewport();
  await expect(target).toHaveClass(/is-selected/);
  await expect.poll(
    () => getNodeTransform(page, targetTestId),
  ).toBe(movedTransform);
});
