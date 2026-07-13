import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Browser, type Locator, type Page, type Response, type TestInfo } from '@playwright/test';
import {
  addProjectMember,
  apiCall,
  approveFeatureStage,
  attachScreenshot,
  createProject,
  login,
  registerHuman,
  submitReviewDecision,
  type BrowserActor,
} from './fixtures.js';

interface QualityFixture {
  actor: BrowserActor;
  projectId: string;
  requirementId: string;
  featureIds: string[];
  taskIds: string[];
  taskTitles: string[];
}

async function createFeatureWorkItems(
  actor: BrowserActor,
  reviewer: BrowserActor,
  projectId: string,
  requirementId: string,
  featureId: string,
): Promise<{ taskIds: string[]; taskTitles: string[] }> {
  const design = await apiCall<{ id: string }>('POST', '/design-docs', {
    actor,
    body: {
      projectId,
      featureIds: [featureId],
      title: 'Responsive quality implementation design',
      markdown: '# Responsive quality implementation design',
      structuredJson: { qualityGate: true },
    },
  });
  const contract = await apiCall<{ id: string }>('POST', '/contracts', {
    actor,
    body: {
      projectId,
      designDocId: design.id,
      contractType: 'api',
      name: 'GET /browser-quality/items',
      markdown: '# Browser quality contract',
      schemaJson: {
        method: 'GET',
        path: '/browser-quality/items',
        requestSchema: { type: 'object' },
        responseSchema: { type: 'object' },
      },
    },
  });

  for (const [target, id] of [['design-docs', design.id], ['contracts', contract.id]] as const) {
    const submission = await apiCall<{ reviewRound: { id: string } }>(
      'POST',
      `/${target}/${id}/submit-review`,
      { actor, body: {} },
    );
    await submitReviewDecision(reviewer, submission.reviewRound.id);
  }
  await apiCall('POST', `/design-docs/${design.id}/freeze`, { actor, body: {} });
  const frozenContract = await apiCall<{ baseline: { id: string } }>(
    'POST',
    `/contracts/${contract.id}/freeze`,
    { actor, body: {} },
  );
  await approveFeatureStage(actor, reviewer, featureId, 'design');

  const taskTitles = ['Implement browser quality API', 'Implement browser quality UI'];
  const tasks: Array<{ id: string }> = [];
  for (const [index, title] of taskTitles.entries()) {
    tasks.push(await apiCall<{ id: string }>('POST', '/tasks', {
      actor,
      body: {
        projectId,
        title,
        markdown: `# ${title}`,
        goal: `${title} with independently reviewable evidence`,
        boundary: { inScope: [`browser-quality-${index + 1}`], outOfScope: ['unrelated features'] },
        completionCriteria: [`${title} passes its required checks`],
        impactAreas: [{
          areaType: 'api',
          areaKey: `GET:/browser-quality/items/${index + 1}`,
          changeType: 'create',
        }],
        featureIds: [featureId],
        requirementIds: [requirementId],
        designDocIds: [design.id],
        contractLinks: [{ contractBaselineId: frozenContract.baseline.id, relationType: 'implements' }],
        testRequirements: [`browser quality check ${index + 1}`],
        deliverables: ['code', 'test evidence'],
      },
    }));
  }
  return { taskIds: tasks.map((task) => task.id), taskTitles };
}

async function createQualityFixture(): Promise<QualityFixture> {
  const actor = await registerHuman('browser-ui-quality');
  const project = await createProject(actor, 'browser-ui-quality');
  const requirement = await apiCall<{ id: string }>('POST', '/requirements', {
    actor,
    body: {
      projectId: project.id,
      title: 'Responsive quality gate requirement',
      summary: 'Stable target for desktop and mobile browser quality checks',
      markdown: '# Responsive quality gate requirement',
      structuredJson: { qualityGate: true },
    },
  });
  const features: Array<{ id: string }> = [];
  for (const suffix of ['A', 'B', 'C']) {
    features.push(await apiCall<{ id: string }>('POST', '/features', {
      actor,
      body: {
        projectId: project.id,
        requirementIds: [requirement.id],
        title: `Responsive quality feature ${suffix}`,
        markdown: `## Responsive quality feature ${suffix}`,
        structuredJson: { qualityGate: true, branch: suffix },
      },
    }));
  }
  const reviewer = await registerHuman('browser-ui-quality-reviewer');
  await addProjectMember(actor, project.id, reviewer, 'reviewer');
  const requirementSubmission = await apiCall<{ reviewRound: { id: string } }>(
    'POST',
    `/requirements/${requirement.id}/submit-review`,
    { actor, body: {} },
  );
  await submitReviewDecision(reviewer, requirementSubmission.reviewRound.id);
  await approveFeatureStage(actor, reviewer, features[0].id, 'feature');
  const workItems = await createFeatureWorkItems(
    actor,
    reviewer,
    project.id,
    requirement.id,
    features[0].id,
  );

  const canvas = await apiCall<{
    nodes: Array<{ id: string; entityType: string; entityId: string }>;
    edges: Array<{ sourceNodeId: string; targetNodeId: string; relationType: string }>;
  }>('GET', `/canvas?projectId=${project.id}&requirementId=${requirement.id}&nodeLimit=100`, { actor });
  expect(canvas.nodes).toHaveLength(13);
  expect(canvas.nodes.some((node) => node.entityType === 'design_phase')).toBe(false);
  for (const entityType of ['feature', 'development_phase', 'verification_phase', 'acceptance_phase']) {
    expect(canvas.nodes.filter((node) => node.entityType === entityType)).toHaveLength(3);
  }
  const identityByNodeId = new Map(canvas.nodes.map((node) => [
    node.id,
    `${node.entityType}:${node.entityId}`,
  ]));
  const workflowTuples = canvas.edges
    .filter((edge) => edge.relationType === 'workflow_next')
    .map((edge) => `${identityByNodeId.get(edge.sourceNodeId)}->${identityByNodeId.get(edge.targetNodeId)}`)
    .sort();
  const expectedWorkflowTuples = features.flatMap((feature) => [
    `requirement:${requirement.id}->feature:${feature.id}`,
    `feature:${feature.id}->development_phase:${feature.id}`,
    `development_phase:${feature.id}->verification_phase:${feature.id}`,
    `verification_phase:${feature.id}->acceptance_phase:${feature.id}`,
  ]).sort();
  expect(workflowTuples).toEqual(expectedWorkflowTuples);
  return {
    actor,
    projectId: project.id,
    requirementId: requirement.id,
    featureIds: features.map((feature) => feature.id),
    ...workItems,
  };
}

async function seriousAxeViolations(page: Page) {
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze();
  return result.violations
    .filter((violation) => violation.impact === 'serious' || violation.impact === 'critical')
    .map((violation) => ({
      id: violation.id,
      impact: violation.impact,
      help: violation.help,
      targets: violation.nodes.flatMap((node) => node.target.map(String)),
    }));
}

async function expectAxeGate(page: Page, label: string): Promise<void> {
  const violations = await seriousAxeViolations(page);
  expect(violations, `${label} 存在 serious/critical axe violations:\n${JSON.stringify(violations, null, 2)}`)
    .toEqual([]);
}

async function textLineCounts(locator: Locator): Promise<Array<{ text: string; lines: number }>> {
  return locator.evaluateAll((elements) => elements
    .filter((element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    })
    .map((element) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      const linePositions = new Set<number>();
      let node = walker.nextNode();
      while (node) {
        if (node.textContent?.trim()) {
          const range = document.createRange();
          range.selectNodeContents(node);
          for (const rect of Array.from(range.getClientRects())) {
            if (rect.width > 0 && rect.height > 0) linePositions.add(Math.round(rect.top));
          }
        }
        node = walker.nextNode();
      }
      return { text: element.textContent?.trim() ?? '', lines: linePositions.size };
    }));
}

async function expectSingleLineTopbarText(page: Page, label: string): Promise<void> {
  const lines = await textLineCounts(page.locator('.topbar__brand, .topbar__link'));
  expect(lines.length, `${label} 没有可见的品牌或导航文本`).toBeGreaterThan(0);
  expect(lines.filter((item) => item.lines > 1), `${label} 顶栏/导航出现逐字或多行换行`).toEqual([]);
}

async function expectNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const metrics = await page.evaluate(() => {
    const topbar = document.querySelector<HTMLElement>('.topbar');
    const navigation = document.querySelector<HTMLElement>('.topbar__nav');
    return {
      viewportWidth: window.innerWidth,
      rootScrollWidth: document.documentElement.scrollWidth,
      bodyScrollWidth: document.body.scrollWidth,
      topbar: topbar ? { clientWidth: topbar.clientWidth, scrollWidth: topbar.scrollWidth } : null,
      navigation: navigation && getComputedStyle(navigation).display !== 'none'
        ? {
            clientWidth: navigation.clientWidth,
            scrollWidth: navigation.scrollWidth,
            overflowX: getComputedStyle(navigation).overflowX,
            left: navigation.getBoundingClientRect().left,
            right: navigation.getBoundingClientRect().right,
          }
        : null,
    };
  });
  expect(metrics.rootScrollWidth, `${label} documentElement 横向溢出`).toBeLessThanOrEqual(metrics.viewportWidth + 1);
  expect(metrics.bodyScrollWidth, `${label} body 横向溢出`).toBeLessThanOrEqual(metrics.viewportWidth + 1);
  expect(metrics.topbar, `${label} 缺少顶栏`).not.toBeNull();
  expect(metrics.topbar!.scrollWidth, `${label} 顶栏内部横向溢出`).toBeLessThanOrEqual(metrics.topbar!.clientWidth + 1);
  if (metrics.navigation) {
    expect(metrics.navigation.left, `${label} 导航左侧越界`).toBeGreaterThanOrEqual(-1);
    expect(metrics.navigation.right, `${label} 导航右侧越界`).toBeLessThanOrEqual(metrics.viewportWidth + 1);
    if (metrics.navigation.scrollWidth > metrics.navigation.clientWidth + 1) {
      expect(['auto', 'scroll'], `${label} 导航溢出未被内部滚动容器约束`)
        .toContain(metrics.navigation.overflowX);
    }
  }
}

async function openMobileNavigation(page: Page): Promise<void> {
  const navigation = page.getByRole('navigation', { name: '主导航' });
  await expect(navigation).toBeVisible();
  const settings = navigation.getByRole('link', { name: '设置', exact: true });
  await settings.scrollIntoViewIfNeeded();
  await settings.click();
  await expect(settings).toHaveAttribute('aria-current', 'page');
  const graph = navigation.getByRole('link', { name: '图谱', exact: true });
  await graph.scrollIntoViewIfNeeded();
}

async function expectElementInsideViewport(locator: Locator, viewportWidth: number, label: string): Promise<void> {
  const box = await locator.boundingBox();
  expect(box, `${label} 不可见`).not.toBeNull();
  expect(box!.x, `${label} 左侧越界`).toBeGreaterThanOrEqual(-1);
  expect(box!.x + box!.width, `${label} 右侧越界`).toBeLessThanOrEqual(viewportWidth + 1);
}

async function expectWorkflowRailQuality(page: Page, fixture: QualityFixture, viewportWidth: number, label: string) {
  const rail = page.getByTestId('workflow-stage-rail');
  const stages = rail.locator('[data-testid^="workflow-stage-"]');
  await expect(rail).toBeVisible();
  await expect(stages).toHaveCount(5);
  await expectElementInsideViewport(rail, viewportWidth, `${label} 五阶段导航`);

  for (const phase of ['requirement', 'feature', 'development', 'verification', 'acceptance']) {
    const stage = page.getByTestId(`workflow-stage-${phase}`);
    await expect(stage).toBeVisible();
    await expectElementInsideViewport(stage, viewportWidth, `${label} ${phase} 阶段`);
  }

  const overlayBoxes = await page.evaluate(() => {
    const toolbar = document.querySelector<HTMLElement>('.graph-toolbar')?.getBoundingClientRect();
    const workflowRail = document.querySelector<HTMLElement>('.workflow-rail')?.getBoundingClientRect();
    return toolbar && workflowRail
      ? { toolbarBottom: toolbar.bottom, railTop: workflowRail.top }
      : null;
  });
  expect(overlayBoxes, `${label} 缺少画布控制层`).not.toBeNull();
  expect(overlayBoxes!.toolbarBottom, `${label} 工具栏遮挡五阶段导航`)
    .toBeLessThanOrEqual(overlayBoxes!.railTop + 1);

  const filters = page.getByRole('group', { name: '按流程状态筛选' });
  await filters.getByRole('button', { name: '待评审', exact: true }).click();
  await expect(filters.getByRole('button', { name: '待评审', exact: true })).toHaveAttribute('aria-pressed', 'true');
  await expectAxeGate(page, `${label} 待评审筛选态`);
  await filters.getByRole('button', { name: '全部', exact: true }).click();

  await page.locator('.react-flow__controls-fitview').click();
  await page.waitForTimeout(500);
  const secondFeature = page.getByTestId(`canvas-node-feature-${fixture.featureIds[1]}`);
  await expect(secondFeature).toBeVisible();
  await secondFeature.focus();
  await secondFeature.press('Enter');
  const branchDrawer = page.getByLabel('详情抽屉');
  await expect(branchDrawer).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(branchDrawer).toBeHidden();
  await expect(secondFeature).toBeFocused();
  await expectAxeGate(page, `${label} 功能点分支选中态`);

  await page.getByTestId('workflow-stage-acceptance').click();
  const acceptance = page.getByTestId(`canvas-node-acceptance_phase-${fixture.featureIds[1]}`);
  await expect(acceptance).toBeVisible();
  await expect(acceptance).toBeInViewport();
  await acceptance.focus();
  await acceptance.press(' ');
  await expect(branchDrawer).toBeVisible();
  await expect(branchDrawer.locator('.drawer__title')).toHaveText('Responsive quality feature B');
  await expect.poll(() => decodeURIComponent(new URL(page.url()).hash)).toContain(`e=feature:${fixture.featureIds[1]}`);
  await expect.poll(() => decodeURIComponent(new URL(page.url()).hash)).toContain('s=acceptance');
  await page.keyboard.press('Escape');
  await expect(branchDrawer).toBeHidden();
  await expect(acceptance).toBeFocused();

  await page.getByTestId('workflow-stage-requirement').click();
  const requirement = page.getByTestId(`canvas-node-requirement-${fixture.requirementId}`);
  await expect(requirement).toBeVisible();
  await expect(requirement).toBeInViewport();
}

function isRequirementCanvasResponse(response: Response, fixture: QualityFixture): boolean {
  const url = new URL(response.url());
  return url.pathname.endsWith('/api/v1/canvas')
    && url.searchParams.get('projectId') === fixture.projectId
    && url.searchParams.get('requirementId') === fixture.requirementId;
}

async function expectRequirementGateRows(page: Page, fixture: QualityFixture): Promise<Locator> {
  const drawer = page.getByLabel('详情抽屉');
  await expect(drawer).toBeVisible();
  const gates = drawer.getByTestId('requirement-design-gates');
  await expect(gates).toBeVisible();
  for (const seq of [1, 2, 3]) {
    await expect(gates.getByText(`FEAT-${seq}`, { exact: true })).toBeVisible();
  }
  await expect(gates.locator('li')).toHaveCount(3);
  return gates;
}

async function expectAggregateDrawerRoutes(
  page: Page,
  fixture: QualityFixture,
  label: string,
  includeSidebarRoute: boolean,
): Promise<void> {
  let gates: Locator;
  if (includeSidebarRoute) {
    // 侧栏“详情”没有画布节点 data，必须由 Drawer 自行从单需求 canvas 投影补齐 Gate。
    const sidebarRequirement = page.locator('.sidebar__item').filter({ hasText: 'Responsive quality gate requirement' });
    const sidebarCanvas = page.waitForResponse(
      (response) => isRequirementCanvasResponse(response, fixture),
      { timeout: 10_000 },
    );
    await sidebarRequirement.getByRole('button', { name: '详情', exact: true }).click();
    expect((await sidebarCanvas).ok(), `${label} 侧栏详情 Gate hydration 请求失败`).toBe(true);
    gates = await expectRequirementGateRows(page, fixture);
  } else {
    await page.goto(`/#/graph?e=${encodeURIComponent(`requirement:${fixture.requirementId}`)}`);
    const deepLinkCanvas = page.waitForResponse(
      (response) => isRequirementCanvasResponse(response, fixture),
      { timeout: 10_000 },
    );
    await page.reload();
    expect((await deepLinkCanvas).ok(), `${label} Requirement 深链 Gate hydration 请求失败`).toBe(true);
    gates = await expectRequirementGateRows(page, fixture);
  }

  const designSummary = page.waitForResponse(
    (response) => response.url().includes(
      `/api/v1/features/${fixture.featureIds[1]}/stages/design/review-summary`,
    ),
    { timeout: 10_000 },
  );
  await gates.getByRole('button', {
    name: '打开Responsive quality feature B的方案设计评审',
    exact: true,
  }).click();
  expect((await designSummary).ok(), `${label} FEAT-2 方案评审查询失败`).toBe(true);
  await expect(page.getByRole('heading', { name: '阶段对抗评审 · 方案设计' })).toBeVisible();
  await expect.poll(() => decodeURIComponent(new URL(page.url()).hash)).toContain(`e=feature:${fixture.featureIds[1]}`);
  await expect.poll(() => decodeURIComponent(new URL(page.url()).hash)).toContain(`f=${fixture.featureIds[1]}`);
  await expect.poll(() => decodeURIComponent(new URL(page.url()).hash)).toContain('s=design');
  await page.keyboard.press('Escape');
  await expect(page.getByLabel('详情抽屉')).toBeHidden();

  if (includeSidebarRoute) {
    // 整页刷新/分享深链会清空 React Query 内存缓存，仍必须自动恢复同一 Gate 列表。
    await page.goto(`/#/graph?e=${encodeURIComponent(`requirement:${fixture.requirementId}`)}`);
    const deepLinkCanvas = page.waitForResponse(
      (response) => isRequirementCanvasResponse(response, fixture),
      { timeout: 10_000 },
    );
    await page.reload();
    expect((await deepLinkCanvas).ok(), `${label} Requirement 深链 Gate hydration 请求失败`).toBe(true);
    await expectRequirementGateRows(page, fixture);
    await page.keyboard.press('Escape');
    await expect(page.getByLabel('详情抽屉')).toBeHidden();
  }

  // 一个功能点可以聚合多个 Agent 工作项；每一项必须独立进入自己的证据链。
  await page.goto(`/#/graph?e=${encodeURIComponent(`feature:${fixture.featureIds[0]}`)}`);
  const workItems = page.getByTestId('feature-work-items');
  await expect(workItems).toBeVisible();
  await expect(workItems.getByRole('heading', { name: 'Agent 工作项（已加载 2 / 共 2）' })).toBeVisible();
  for (const taskTitle of fixture.taskTitles) await expect(workItems.getByText(taskTitle, { exact: true })).toBeVisible();
  await workItems.getByRole('button', {
    name: `打开${fixture.taskTitles[1]}的完整证据链`,
    exact: true,
  }).click();
  await expect(page.getByRole('button', { name: '证据', exact: true })).toHaveClass(/is-active/);
  await expect(page.getByText('尚未提交变更集——证据链从第一次提交开始生长')).toBeVisible();
  await expect.poll(() => decodeURIComponent(new URL(page.url()).hash)).toContain(`e=task:${fixture.taskIds[1]}`);
  await expect.poll(() => decodeURIComponent(new URL(page.url()).hash)).toContain('p=evidence');
  await page.keyboard.press('Escape');
  await expect(page.getByLabel('详情抽屉')).toBeHidden();
}

async function expectPaginatedFeatureWorkItems(page: Page, fixture: QualityFixture): Promise<void> {
  const featureId = fixture.featureIds[2];
  const tasks = Array.from({ length: 101 }, (_, index) => ({
    id: `browser-pagination-task-${index + 1}`,
    seq: 10_000 + index,
    projectId: fixture.projectId,
    title: `Browser paginated work item ${index + 1}`,
    status: 'ready',
    version: 1,
  }));
  const taskRoute = '**/api/v1/tasks?**';
  await page.route(taskRoute, async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get('featureId') !== featureId) {
      await route.continue();
      return;
    }
    const pageNumber = Number(url.searchParams.get('page') ?? '1');
    const pageSize = Number(url.searchParams.get('pageSize') ?? '100');
    const offset = (pageNumber - 1) * pageSize;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        items: tasks.slice(offset, offset + pageSize),
        total: tasks.length,
        page: pageNumber,
        pageSize,
      }),
    });
  });

  try {
    await page.goto(`/#/graph?e=${encodeURIComponent(`feature:${featureId}`)}`);
    const workItems = page.getByTestId('feature-work-items');
    await expect(workItems).toBeVisible();
    await expect(workItems.getByRole('heading', {
      name: 'Agent 工作项（已加载 100 / 共 101）',
    })).toBeVisible();
    await expect(workItems.getByText('Browser paginated work item 101', { exact: true })).toBeHidden();

    const secondPage = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.pathname.endsWith('/api/v1/tasks')
        && url.searchParams.get('featureId') === featureId
        && url.searchParams.get('page') === '2';
    });
    await workItems.getByTestId('feature-work-items-load-more').click();
    expect((await secondPage).ok(), 'Feature 工作项第二页加载失败').toBe(true);
    await expect(workItems.getByRole('heading', {
      name: 'Agent 工作项（已加载 101 / 共 101）',
    })).toBeVisible();
    await expect(workItems.getByText('Browser paginated work item 101', { exact: true })).toBeVisible();
    await expect(workItems.getByTestId('feature-work-items-load-more')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(page.getByLabel('详情抽屉')).toBeHidden();
  } finally {
    await page.unroute(taskRoute);
  }
}

async function exerciseViewport(
  browser: Browser,
  fixture: QualityFixture,
  viewport: { width: number; height: number },
  kind: 'desktop' | 'mobile',
  testInfo: TestInfo,
): Promise<void> {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  try {
    await login(page, fixture.actor, fixture.projectId);
    await expectNoHorizontalOverflow(page, `${kind} dashboard`);
    await expectSingleLineTopbarText(page, `${kind} dashboard`);
    await expectAxeGate(page, `${kind} dashboard`);

    const projectSelect = page.getByRole('combobox', { name: '选择项目' });
    await projectSelect.focus();
    await projectSelect.selectOption('__create__');
    const modal = page.getByRole('dialog', { name: '新建项目' });
    await expect(modal).toBeVisible();
    await expect(page.locator('#proj-name')).toBeFocused();
    await expectElementInsideViewport(modal, viewport.width, `${kind} modal`);
    await page.keyboard.press('Escape');
    await expect(modal).toBeHidden();
    await expect(projectSelect).toBeFocused();

    if (kind === 'mobile') await openMobileNavigation(page);
    await page.getByRole('link', { name: '图谱', exact: true }).click();
    await expect(page).toHaveURL(/#\/graph/);
    await expect(page.locator('.react-flow')).toBeVisible();
    await expectNoHorizontalOverflow(page, `${kind} canvas`);
    await test.step(`${kind}: workflow rail and filter accessibility`, async () => {
      await expectWorkflowRailQuality(page, fixture, viewport.width, `${kind} canvas`);
    });
    await test.step(`${kind}: hydrated gates and aggregate work items`, async () => {
      await expectAggregateDrawerRoutes(page, fixture, `${kind} canvas`, kind === 'desktop');
    });
    if (kind === 'desktop') {
      await test.step('desktop: paginated Feature work items beyond 100', async () => {
        await expectPaginatedFeatureWorkItems(page, fixture);
      });
    }
    await page.locator('.react-flow__controls-fitview').click();
    await page.waitForTimeout(500);

    const node = page.getByTestId(`canvas-node-requirement-${fixture.requirementId}`);
    await expect(node).toBeVisible();
    await node.focus();
    await node.press('Enter');
    const drawer = page.getByLabel('详情抽屉');
    await expect(drawer).toBeVisible();
    await expect(page.getByRole('button', { name: '关闭抽屉' })).toBeFocused();
    await expectElementInsideViewport(drawer, viewport.width, `${kind} drawer`);
    await expectNoHorizontalOverflow(page, `${kind} canvas drawer`);
    await expectAxeGate(page, `${kind} canvas drawer`);
    await attachScreenshot(page, testInfo, `ui-quality-${kind}-${viewport.width}`);

    await page.keyboard.press('Escape');
    await expect(drawer).toBeHidden();
    await expect(node).toBeFocused();
  } finally {
    await context.close();
  }
}

test.describe.serial('desktop and mobile release quality gates', () => {
  let fixture: QualityFixture;

  test.beforeAll(async () => {
    fixture = await createQualityFixture();
  });

  test('desktop', async ({ browser }, testInfo) => {
    test.setTimeout(180_000);
    await exerciseViewport(browser, fixture, { width: 1280, height: 800 }, 'desktop', testInfo);
  });

  test('mobile', async ({ browser }, testInfo) => {
    test.setTimeout(180_000);
    await exerciseViewport(browser, fixture, { width: 390, height: 844 }, 'mobile', testInfo);
  });
});
