import pg from 'pg';
import { expect, test, type Page } from '@playwright/test';
import { BROWSER_DATABASE_URL } from './config.js';
import {
  addProjectMember,
  apiCall,
  attachScreenshot,
  createProject,
  login,
  registerHuman,
  type BrowserActor,
} from './fixtures.js';

async function switchPlanningStage(page: Page, stage: 'design' | 'contract' | 'task'): Promise<void> {
  const stageNavigation = page.getByRole('navigation', { name: '规划阶段' });
  const button = page.getByTestId(`planning-stage-${stage}`);
  await expect(button).toBeVisible();
  const [navigationBox, buttonBox] = await Promise.all([
    stageNavigation.boundingBox(),
    button.boundingBox(),
  ]);
  expect(navigationBox).not.toBeNull();
  expect(buttonBox).not.toBeNull();
  expect(navigationBox!.height).toBeGreaterThanOrEqual(buttonBox!.height);
  await button.click();
  await expect(button).toHaveAttribute('aria-current', 'step');
}

async function approveFeatureStageViaUi(
  submitterPage: Page,
  reviewerPage: Page,
  input: {
    entityType: 'feature' | 'design';
    entityId: string;
    featureId: string;
    stage: 'feature' | 'design';
    observer: BrowserActor;
  },
): Promise<void> {
  const query = new URLSearchParams({
    e: `${input.entityType}:${input.entityId}`,
    f: input.featureId,
    s: input.stage,
  });
  const deepLink = `/#/graph?${query.toString()}`;
  await submitterPage.goto(deepLink);
  await submitterPage.getByRole('button', { name: '提交阶段评审', exact: true }).click();
  await expect.poll(async () => {
    const summary = await apiCall<{
      review: { latestStatus: string | null };
    }>('GET', `/features/${input.featureId}/stages/${input.stage}/review-summary`, {
      actor: input.observer,
    });
    return summary.review.latestStatus;
  }).toBe('open');
  await reviewerPage.goto(deepLink);
  await reviewerPage.getByRole('button', { name: '通过本轮评审', exact: true }).click();
  await expect.poll(async () => {
    const summary = await apiCall<{
      review: { effectiveStatus: string | null; isCurrent: boolean };
    }>('GET', `/features/${input.featureId}/stages/${input.stage}/review-summary`, {
      actor: input.observer,
    });
    return `${summary.review.effectiveStatus}:${summary.review.isCurrent}`;
  }).toBe('approved:true');
}

test('human planning UI creates a frozen-baseline task chain', async ({ browser }, testInfo) => {
  const owner = await registerHuman('browser-planning-owner');
  const reviewer = await registerHuman('browser-planning-reviewer');
  const project = await createProject(owner, 'browser-planning');
  await addProjectMember(owner, project.id, reviewer, 'reviewer');

  const ownerContext = await browser.newContext();
  const reviewerContext = await browser.newContext();
  const page = await ownerContext.newPage();
  const reviewPage = await reviewerContext.newPage();
  const requirementTitle = 'UI planned requirement';
  const featureTitle = 'UI planned feature';
  const designTitle = 'UI planned design';
  const contractName = 'POST /ui-planned';
  const taskTitle = 'Implement UI planned contract';

  try {
    await login(page, owner, project.id);
    await page.goto('/#/requirements');
    await page.getByRole('button', { name: '新建需求' }).click();
    await page.locator('#req-title').fill(requirementTitle);
    await page.locator('#req-summary').fill('Created through the browser planning gate');
    await page.locator('#req-md').fill(`# ${requirementTitle}\n\n- Browser acceptance`);
    await page.locator('.form-card').getByRole('button', { name: '创建', exact: true }).click();
    const requirementItem = page.locator('.req-item').filter({ hasText: requirementTitle });
    await expect(requirementItem).toBeVisible();
    await requirementItem.getByRole('button', { name: '继续编排' }).click();
    await expect(page.getByTestId('feature-form')).toBeVisible();

    const featureForm = page.getByTestId('feature-form');
    await featureForm.locator('input').nth(0).fill(featureTitle);
    await featureForm.locator('input').nth(1).fill('Feature created in planning UI');
    await featureForm.locator('textarea').fill('- Browser acceptance');
    await featureForm.getByRole('button', { name: '创建功能点' }).click();
    await expect(page.locator('.planning-list').getByText(featureTitle)).toBeVisible();

    const requirements = await apiCall<{ items: Array<{ id: string; title: string }> }>(
      'GET',
      `/requirements?projectId=${project.id}&pageSize=100`,
      { actor: owner },
    );
    const requirement = requirements.items.find((item) => item.title === requirementTitle);
    expect(requirement).toBeTruthy();
    const features = await apiCall<{ items: Array<{ id: string; title: string }> }>(
      'GET',
      `/features?projectId=${project.id}&requirementId=${requirement!.id}&pageSize=100`,
      { actor: owner },
    );
    const feature = features.items.find((item) => item.title === featureTitle);
    expect(feature).toBeTruthy();

    // Requirement 和 Feature 阶段都通过真实抽屉动作提交并由独立 Human Reviewer 决策。
    await page.goto(`/#/graph?e=${encodeURIComponent(`requirement:${requirement!.id}`)}`);
    await page.getByRole('button', { name: '提交评审' }).click();
    await login(reviewPage, reviewer, project.id);
    await reviewPage.goto(`/#/graph?e=${encodeURIComponent(`requirement:${requirement!.id}`)}`);
    await reviewPage.getByRole('button', { name: '通过', exact: true }).click();
    await expect.poll(async () => {
      const reviews = await apiCall<{ items: Array<{ status: string }> }>(
        'GET',
        `/reviews?targetType=requirement&targetId=${requirement!.id}&pageSize=10`,
        { actor: owner },
      );
      return reviews.items[0]?.status ?? null;
    }).toBe('approved');
    await approveFeatureStageViaUi(page, reviewPage, {
      entityType: 'feature',
      entityId: feature!.id,
      featureId: feature!.id,
      stage: 'feature',
      observer: owner,
    });

    await page.goto(`/#/planning?requirement=${requirement!.id}`);

    await switchPlanningStage(page, 'design');
    const designForm = page.getByTestId('design-form');
    await designForm.locator('input').nth(0).fill(designTitle);
    await designForm.locator('input').nth(1).fill('Design created in planning UI');
    await designForm.locator('textarea').nth(0).fill(`# ${designTitle}\n\nDesign body`);
    await designForm.getByRole('button', { name: '创建设计' }).click();
    await expect(page.locator('.planning-list').getByText(designTitle)).toBeVisible();

    await switchPlanningStage(page, 'contract');
    const contractForm = page.getByTestId('contract-form');
    await contractForm.locator('input').fill(contractName);
    await contractForm.locator('textarea').nth(0).fill(`# ${contractName}`);
    await contractForm.getByRole('button', { name: '创建契约' }).click();
    await expect(page.locator('.planning-list').getByText(contractName)).toBeVisible();

    const designs = await apiCall<{ items: Array<{ id: string; title: string; status: string }>}>(
      'GET',
      `/design-docs?projectId=${project.id}&featureId=${feature!.id}&pageSize=100`,
      { actor: owner },
    );
    const design = designs.items.find((item) => item.title === designTitle);
    expect(design).toBeTruthy();
    const contracts = await apiCall<{
      items: Array<{ id: string; name: string; status: string; activeBaselineId?: string | null }>;
    }>('GET', `/contracts?projectId=${project.id}&pageSize=100`, { actor: owner });
    const contract = contracts.items.find((item) => item.name === contractName);
    expect(contract).toBeTruthy();

    await page.goto(`/#/graph?e=${encodeURIComponent(`design:${design!.id}`)}`);
    await expect(page.getByTestId('document-content')).toBeVisible();
    await page.getByRole('button', { name: '提交评审' }).click();
    await reviewPage.goto(`/#/graph?e=${encodeURIComponent(`design:${design!.id}`)}`);
    await reviewPage.getByRole('button', { name: '通过', exact: true }).click();
    await expect.poll(async () => (
      await apiCall<{ status: string }>('GET', `/design-docs/${design!.id}`, { actor: owner })
    ).status).toBe('approved');
    await page.getByRole('button', { name: '冻结', exact: true }).click();
    await expect(page.getByLabel('详情抽屉').getByText('已冻结', { exact: true })).toBeVisible();

    await page.goto(`/#/graph?e=${encodeURIComponent(`contract:${contract!.id}`)}`);
    await expect(page.getByTestId('document-content')).toBeVisible();
    await page.getByRole('button', { name: '提交评审' }).click();

    await reviewPage.goto(`/#/graph?e=${encodeURIComponent(`contract:${contract!.id}`)}`);
    await reviewPage.getByRole('button', { name: '通过', exact: true }).click();
    await expect.poll(async () => (
      await apiCall<{ status: string }>('GET', `/contracts/${contract!.id}`, { actor: owner })
    ).status).toBe('approved');
    await page.getByRole('button', { name: '冻结契约' }).click();
    await expect(page.getByLabel('详情抽屉').getByText('已冻结', { exact: true })).toBeVisible();

    let frozenBaselineId = '';
    await expect.poll(async () => {
      const current = await apiCall<{ status: string; activeBaselineId?: string | null }>(
        'GET',
        `/contracts/${contract!.id}`,
        { actor: owner },
      );
      frozenBaselineId = current.activeBaselineId ?? '';
      return current.status;
    }).toBe('frozen');
    expect(frozenBaselineId).not.toBe('');
    await attachScreenshot(page, testInfo, 'planning-contract-frozen');
    await approveFeatureStageViaUi(page, reviewPage, {
      entityType: 'design',
      entityId: design!.id,
      featureId: feature!.id,
      stage: 'design',
      observer: owner,
    });

    await page.goto(`/#/planning?requirement=${requirement!.id}`);
    await switchPlanningStage(page, 'task');
    const taskForm = page.getByTestId('task-form');
    const baselineGroup = taskForm.getByRole('group', { name: '冻结契约 Baseline' });
    await expect(baselineGroup).toBeVisible();
    await baselineGroup.getByLabel(contractName).check();
    await taskForm.getByLabel('标题').fill(taskTitle);
    await taskForm.locator('textarea').nth(0).fill('Implement the frozen browser-created contract');
    await taskForm.locator('textarea').nth(1).fill('frontend/src/browser-planned');
    await taskForm.locator('textarea').nth(2).fill('Unrelated systems');
    await taskForm.getByRole('button', { name: '创建任务' }).click();
    await expect(page.locator('.planning-list').getByText(taskTitle)).toBeVisible();

    const tasks = await apiCall<{ items: Array<{ id: string; title: string }> }>(
      'GET',
      `/tasks?projectId=${project.id}&requirementId=${requirement!.id}&pageSize=100`,
      { actor: owner },
    );
    const task = tasks.items.find((item) => item.title === taskTitle);
    expect(task).toBeTruthy();
    const client = new pg.Client({ connectionString: BROWSER_DATABASE_URL });
    await client.connect();
    try {
      const linked = await client.query(
        'SELECT baseline_id FROM task_contract_links WHERE task_id = $1 AND deleted_at IS NULL',
        [task!.id],
      );
      expect(linked.rows.map((row) => row.baseline_id)).toEqual([frozenBaselineId]);
    } finally {
      await client.end();
    }
    await attachScreenshot(page, testInfo, 'planning-task-frozen-baseline');
  } finally {
    await Promise.allSettled([ownerContext.close(), reviewerContext.close()]);
  }
});
