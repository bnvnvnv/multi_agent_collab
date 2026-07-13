import AxeBuilder from '@axe-core/playwright';
import {
  expect,
  test,
  type Browser,
  type Locator,
  type Page,
  type TestInfo,
} from '@playwright/test';
import {
  apiCall,
  approveReviewableEntity,
  approveWorkflowStage,
  attachScreenshot,
  claimStageWork,
  createBrowserWorkflowFixture,
  login,
  submitReviewDecision,
  submitWorkflowStage,
  type BrowserWorkflowFixture,
} from './fixtures.js';

interface CanvasNode {
  id: string;
  entityType: string;
  entityId: string;
  seq?: number | null;
  status: string;
  phase?: string;
  workflow?: {
    metrics?: Array<{ key: string; value: number; total?: number }>;
  };
}

interface CanvasPayload {
  nodes: CanvasNode[];
  edges: Array<{
    sourceNodeId: string;
    targetNodeId: string;
    relationType: string;
  }>;
}

interface QualityFixture extends BrowserWorkflowFixture {
  requirementId: string;
  featureIds: string[];
  designDocIds: string[];
  baselineIds: string[];
  taskIds: string[];
  taskTitles: string[];
}

const NODE_STATE_LABELS = {
  available: '待领取',
  pending_review: '待审核',
  approved: '审核通过',
  changes_requested: '审核不通过',
} as const;

const NODE_PHASE: Record<string, string> = {
  requirement_analysis_phase: 'analysis',
  requirement_design_phase: 'design',
  task_split_phase: 'split',
  task: 'development',
  verification_phase: 'verification',
  acceptance_phase: 'acceptance',
};

function nodeTestId(entityType: string, entityId: string): string {
  return `canvas-node-${entityType}-${entityId}`;
}

async function requirementCanvas(fixture: QualityFixture): Promise<CanvasPayload> {
  return apiCall(
    'GET',
    `/canvas?projectId=${fixture.project.id}&requirementId=${fixture.requirementId}`,
    { actor: fixture.owner },
  );
}

async function refreshGraph(page: Page): Promise<void> {
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('.react-flow')).toBeVisible();
  const fitView = page.getByRole('button', { name: '适应可读视图', exact: true });
  await expect(fitView).toHaveAttribute('title', '适应可读视图');
  await fitView.click();
  await page.waitForTimeout(350);
}

async function expectTopology(
  page: Page,
  fixture: QualityFixture,
  expectedTypes: string[],
  expectedWorkflowEdges: number,
): Promise<CanvasPayload> {
  const canvas = await requirementCanvas(fixture);
  expect(canvas.nodes.map((node) => node.entityType).sort()).toEqual([...expectedTypes].sort());
  expect(canvas.edges.filter((edge) => edge.relationType === 'workflow_next')).toHaveLength(expectedWorkflowEdges);
  expect(canvas.nodes.some((node) => node.entityType === 'feature')).toBe(false);
  expect(canvas.nodes.some((node) => node.entityType === 'test_case')).toBe(false);
  await refreshGraph(page);
  return canvas;
}

async function expectNodeState(
  page: Page,
  entityType: string,
  entityId: string,
  state: keyof typeof NODE_STATE_LABELS,
): Promise<Locator> {
  const node = page.getByTestId(nodeTestId(entityType, entityId));
  const phase = NODE_PHASE[entityType];
  if (phase && await node.count() === 0) {
    await page.getByTestId(`workflow-stage-${phase}`).click();
    await page.waitForTimeout(450);
  }
  await expect(node).toBeVisible();
  await expect(node).toHaveAttribute('data-review-state', state);
  await expect(node.locator('.status-badge')).toHaveText(NODE_STATE_LABELS[state]);
  return node;
}

async function expectBusyWorkerAnimation(node: Locator): Promise<void> {
  const seat = node.locator('.office-seat--busy').first();
  await expect(seat).toBeVisible();
  const arm = seat.locator('.office-seat__arm--front');
  const animation = await arm.evaluate((element) => {
    const running = element.getAnimations().find((candidate) => candidate.playState === 'running');
    const timing = running?.effect?.getComputedTiming();
    return {
      animationName: getComputedStyle(element).animationName,
      playState: running?.playState ?? null,
      duration: timing?.duration ?? null,
    };
  });
  expect(animation).toMatchObject({ animationName: 'office-seat-type-front', playState: 'running', duration: 400 });

  const frames = new Set<string>();
  for (let index = 0; index < 5; index += 1) {
    frames.add(await arm.evaluate((element) => getComputedStyle(element).transform));
    await new Promise((resolve) => setTimeout(resolve, 90));
  }
  expect(frames.size, 'busy 小人的打字手臂必须产生不同动画帧').toBeGreaterThan(1);
}

async function expectErrorWorkerAnimation(node: Locator): Promise<void> {
  const seat = node.locator('.office-seat--error').first();
  await expect(seat).toBeVisible();
  const sweat = seat.locator('.office-seat__sweat');
  const animation = await sweat.evaluate((element) => {
    const running = element.getAnimations().find((candidate) => candidate.playState === 'running');
    return {
      animationName: getComputedStyle(element).animationName,
      playState: running?.playState ?? null,
    };
  });
  expect(animation).toMatchObject({ animationName: 'office-seat-sweat', playState: 'running' });
}

async function expectCelebrateWorkerAnimation(node: Locator): Promise<void> {
  const seat = node.locator('.office-seat--celebrate.is-celebrating').first();
  await expect(seat).toBeVisible();
  const person = seat.locator('.office-seat__person');
  const animation = await person.evaluate((element) => {
    const running = element.getAnimations().find((candidate) => candidate.playState === 'running');
    return {
      animationName: getComputedStyle(element).animationName,
      playState: running?.playState ?? null,
    };
  });
  expect(animation).toMatchObject({ animationName: 'office-seat-jump', playState: 'running' });
}

async function expectReducedMotionWorkstations(page: Page, label: string): Promise<void> {
  const seat = page.locator('.office-seat').first();
  await expect(seat).toBeVisible();
  const animationNames = await seat.evaluate((element) => [
    element.querySelector('.office-seat__person'),
    element.querySelector('.office-seat__arm--front'),
    element.querySelector('.office-seat__sweat'),
  ].map((target) => target ? getComputedStyle(target).animationName : 'missing'));
  expect(animationNames, `${label} reduced-motion 下工位仍有循环动画`).toEqual(['none', 'none', 'none']);
}

async function createDesignFacts(fixture: QualityFixture): Promise<void> {
  for (const [index, suffix] of ['A', 'B'].entries()) {
    const feature = await apiCall<{ id: string }>('POST', '/features', {
      actor: fixture.owner,
      body: {
        projectId: fixture.project.id,
        requirementIds: [fixture.requirementId],
        title: `Quality feature ${suffix}`,
        markdown: `## Quality feature ${suffix}`,
        structuredJson: { acceptanceCriteriaIds: [`quality-ac-${suffix.toLowerCase()}`] },
        acceptanceCriteriaIds: [`quality-ac-${suffix.toLowerCase()}`],
      },
    });
    const design = await apiCall<{ id: string }>('POST', '/design-docs', {
      actor: fixture.owner,
      body: {
        projectId: fixture.project.id,
        featureIds: [feature.id],
        title: `Quality design ${suffix}`,
        markdown: `# Quality design ${suffix}\n\nVersioned browser design evidence.`,
        structuredJson: { branch: suffix },
      },
    });
    await approveReviewableEntity(fixture.owner, fixture.evidenceReviewer, 'design-docs', design.id);
    await apiCall('POST', `/design-docs/${design.id}/freeze`, { actor: fixture.owner, body: {} });

    const contract = await apiCall<{ id: string }>('POST', '/contracts', {
      actor: fixture.owner,
      body: {
        projectId: fixture.project.id,
        designDocId: design.id,
        contractType: 'api',
        name: `POST /quality/${index + 1}`,
        schemaJson: { method: 'POST', path: `/quality/${index + 1}` },
      },
    });
    await approveReviewableEntity(fixture.owner, fixture.evidenceReviewer, 'contracts', contract.id);
    const frozen = await apiCall<{ baseline: { id: string } }>(
      'POST',
      `/contracts/${contract.id}/freeze`,
      { actor: fixture.owner, body: {} },
    );
    fixture.featureIds.push(feature.id);
    fixture.designDocIds.push(design.id);
    fixture.baselineIds.push(frozen.baseline.id);
  }
}

async function createTaskDrafts(fixture: QualityFixture): Promise<void> {
  for (const [index, featureId] of fixture.featureIds.entries()) {
    const title = `Quality delivery task ${index + 1}`;
    const task = await apiCall<{ id: string; status: string }>('POST', '/tasks', {
      actor: fixture.owner,
      body: {
        projectId: fixture.project.id,
        title,
        featureIds: [featureId],
        requirementIds: [fixture.requirementId],
        designDocIds: [fixture.designDocIds[index]],
        goal: `Deliver quality branch ${index + 1}`,
        boundary: { inScope: [`quality branch ${index + 1}`], outOfScope: ['other branches'] },
        completionCriteria: ['All required cases pass', 'Acceptance review approves'],
        impactAreas: [
          { areaType: 'api', areaKey: `POST:/quality/${index + 1}`, changeType: 'modify' },
          { areaType: 'path', areaKey: fixture.git.changedFile, changeType: 'modify' },
        ],
        testRequirements: ['happy path', 'boundary path'],
        deliverables: ['source code', 'test evidence'],
        contractLinks: [{ contractBaselineId: fixture.baselineIds[index], relationType: 'implements' }],
      },
    });
    expect(task.status).toBe('draft');
    fixture.taskIds.push(task.id);
    fixture.taskTitles.push(title);
  }
}

async function deliverTask(fixture: QualityFixture, taskId: string, index: number): Promise<void> {
  const claimed = await apiCall<{ contextSnapshotId: string }>('POST', `/tasks/${taskId}/claim`, {
    actor: fixture.owner,
    body: {},
  });
  await apiCall('POST', `/tasks/${taskId}/start`, { actor: fixture.owner, body: {} });
  const changeset = await apiCall<{ id: string }>(
    'POST',
    `/tasks/${taskId}/changesets`,
    {
      actor: fixture.owner,
      body: {
        contextSnapshotId: claimed.contextSnapshotId,
        repositoryId: fixture.repository.id,
        branch: fixture.git.branch,
        headCommitSha: fixture.git.headCommitSha,
        diffSummary: `Verified browser change for task ${index + 1}`,
        changedAreas: [`path:${fixture.git.changedFile}`],
      },
    },
  );
  await approveWorkflowStage(fixture.owner, fixture.stageReviewer, taskId, 'development');

  const cases = await Promise.all(['happy path', 'boundary path'].map((kind) => apiCall<{ id: string }>(
    'POST',
    `/tasks/${taskId}/test-cases`,
    {
      actor: fixture.tester,
      body: {
        title: `Task ${index + 1} ${kind}`,
        steps: ['prepare fixture', `execute ${kind}`],
        expectedResult: `${kind} passes`,
        acceptanceCriteriaId: `quality-ac-${index === 0 ? 'a' : 'b'}`,
      },
    },
  )));
  for (const testCase of cases) {
    await apiCall('POST', `/tasks/${taskId}/test-runs`, {
      actor: fixture.tester,
      body: {
        testCaseId: testCase.id,
        changesetId: changeset.id,
        status: 'passed',
        actualResult: 'Browser quality evidence passed',
      },
    });
  }
  await approveWorkflowStage(fixture.owner, fixture.stageReviewer, taskId, 'verification');
  await approveWorkflowStage(fixture.owner, fixture.acceptanceReviewer, taskId, 'acceptance');
}

async function expectNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const result = await page.evaluate(() => ({
    viewport: document.documentElement.clientWidth,
    root: document.documentElement.scrollWidth,
    body: document.body.scrollWidth,
    topbar: document.querySelector<HTMLElement>('.topbar')
      ? {
          client: document.querySelector<HTMLElement>('.topbar')!.clientWidth,
          scroll: document.querySelector<HTMLElement>('.topbar')!.scrollWidth,
        }
      : null,
  }));
  expect(result.root, `${label} documentElement 横向溢出`).toBeLessThanOrEqual(result.viewport + 1);
  expect(result.body, `${label} body 横向溢出`).toBeLessThanOrEqual(result.viewport + 1);
  expect(result.topbar, `${label} 缺少顶栏`).not.toBeNull();
  expect(result.topbar!.scroll, `${label} 顶栏内部横向溢出`).toBeLessThanOrEqual(result.topbar!.client + 1);
}

async function expectNodesDoNotOverlap(page: Page, label: string): Promise<void> {
  const boxes = await page.locator('.react-flow__node').evaluateAll((nodes) => nodes.map((node) => {
    const box = node.getBoundingClientRect();
    return { id: node.getAttribute('data-id') ?? '', x: box.x, y: box.y, width: box.width, height: box.height };
  }));
  for (let left = 0; left < boxes.length; left += 1) {
    for (let right = left + 1; right < boxes.length; right += 1) {
      const a = boxes[left];
      const b = boxes[right];
      const overlapWidth = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      const overlapHeight = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      expect(
        overlapWidth > 1 && overlapHeight > 1,
        `${label} 节点重叠 ${a.id} / ${b.id}: ${overlapWidth}x${overlapHeight}`,
      ).toBe(false);
    }
  }
}

async function expectReadableVisibleNodes(
  page: Page,
  label: string,
  minimumWidth: number,
): Promise<void> {
  const boxes = await page.locator('.react-flow__node').evaluateAll((nodes) => {
    const pane = document.querySelector('.react-flow')?.getBoundingClientRect();
    if (!pane) return [];
    return nodes.map((node) => {
      const box = node.getBoundingClientRect();
      return { id: node.getAttribute('data-id') ?? '', x: box.x, y: box.y, width: box.width, height: box.height };
    }).filter((box) => (
      box.x + box.width > pane.x
      && box.x < pane.x + pane.width
      && box.y + box.height > pane.y
      && box.y < pane.y + pane.height
    ));
  });
  expect(boxes.length, `${label} 可视区域没有业务节点`).toBeGreaterThan(0);
  for (const box of boxes) {
    expect(box.width, `${label} 节点 ${box.id} 被缩成不可读宽度`).toBeGreaterThanOrEqual(minimumWidth);
  }
}

async function expectStrictWorkflowLanguage(page: Page): Promise<void> {
  const body = await page.locator('body').innerText();
  for (const obsolete of ['方案设计', '编码实现', '测试验证', '完整验收']) {
    expect(body, `界面仍出现废弃阶段术语「${obsolete}」`).not.toContain(obsolete);
  }
  const rail = page.getByRole('navigation', { name: '研发六阶段导航' });
  await expect(rail.locator('[data-testid^="workflow-stage-"]')).toHaveCount(6);
  for (const stage of ['需求分析', '需求设计', '任务拆分', '代码编写', '测试', '验收']) {
    await expect(rail.getByText(stage, { exact: true })).toBeVisible();
  }
}

async function expectAxeGate(page: Page, label: string): Promise<void> {
  const results = await new AxeBuilder({ page }).analyze();
  const serious = results.violations.filter((violation) => (
    violation.impact === 'serious' || violation.impact === 'critical'
  ));
  expect(serious, `${label} 存在严重可访问性问题`).toEqual([]);
}

async function exerciseViewport(
  browser: Browser,
  fixture: QualityFixture,
  viewport: { width: number; height: number },
  label: 'desktop' | 'mobile',
  testInfo: TestInfo,
): Promise<void> {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  await page.emulateMedia({ reducedMotion: 'reduce' });
  try {
    await login(page, fixture.owner, fixture.project.id);
    await page.goto('/#/graph');
    await expect(page.locator('.react-flow')).toBeVisible();
    const topology = await requirementCanvas(fixture);
    expect(topology.nodes).toHaveLength(3 + 3 * fixture.taskIds.length);
    const fitView = page.getByRole('button', { name: '适应可读视图', exact: true });
    await expect(fitView).toHaveAttribute('title', '适应可读视图');
    await fitView.click();
    await page.waitForTimeout(450);
    await expectReadableVisibleNodes(page, `${label} 画布`, label === 'mobile' ? 200 : 175);
    await expectStrictWorkflowLanguage(page);
    await expectNoHorizontalOverflow(page, `${label} 画布`);
    await expectNodesDoNotOverlap(page, `${label} 画布`);
    await expectAxeGate(page, `${label} 画布`);
    await expectReducedMotionWorkstations(page, `${label} 画布`);
    await attachScreenshot(page, testInfo, `six-stage-canvas-${label}-${viewport.width}`);

    const rail = page.getByTestId('workflow-stage-rail');
    const railBox = await rail.boundingBox();
    expect(railBox, `${label} 缺少六阶段导航`).not.toBeNull();
    expect(railBox!.x, `${label} 六阶段导航左侧越界`).toBeGreaterThanOrEqual(-1);
    expect(railBox!.x + railBox!.width, `${label} 六阶段导航右侧越界`)
      .toBeLessThanOrEqual(viewport.width + 1);

    await page.getByTestId('workflow-stage-acceptance').click();
    await page.waitForTimeout(450);
    const acceptance = page.getByTestId(nodeTestId('acceptance_phase', fixture.taskIds[1]));
    await expect(acceptance).toBeVisible();
    await expect(acceptance).toBeInViewport();
    await acceptance.focus();
    await acceptance.press('Enter');
    const drawer = page.getByLabel('详情抽屉');
    await expect(drawer).toBeVisible();
    const drawerBox = await drawer.boundingBox();
    expect(drawerBox, `${label} 抽屉不可见`).not.toBeNull();
    expect(drawerBox!.x, `${label} 抽屉左侧越界`).toBeGreaterThanOrEqual(-1);
    expect(drawerBox!.x + drawerBox!.width, `${label} 抽屉右侧越界`).toBeLessThanOrEqual(viewport.width + 1);
    await drawer.getByRole('tab', { name: '对抗评审' }).click();
    await expect(drawer.getByRole('heading', { name: '阶段对抗评审 · 验收' })).toBeVisible();
    await expect.poll(() => decodeURIComponent(new URL(page.url()).hash)).toContain(`e=task:${fixture.taskIds[1]}`);
    await expect.poll(() => decodeURIComponent(new URL(page.url()).hash)).toContain('ws=acceptance');
    await expectNoHorizontalOverflow(page, `${label} 验收抽屉`);
    await attachScreenshot(page, testInfo, `six-stage-quality-${label}-${viewport.width}`);
  } finally {
    await context.close();
  }
}

test.describe.serial('strict six-stage progressive canvas and visual quality', () => {
  let fixture: QualityFixture;

  test.beforeAll(async () => {
    const base = await createBrowserWorkflowFixture('browser-six-stage-quality');
    const requirement = await apiCall<{ id: string }>('POST', '/requirements', {
      actor: base.owner,
      body: {
        projectId: base.project.id,
        title: 'Strict progressive browser requirement',
        markdown: '# Strict progressive browser requirement\n\n- Delivery remains traceable',
        structuredJson: { acceptanceCriteria: [{ id: 'quality-root-ac', text: 'Delivery remains traceable' }] },
        repositoryIds: [base.repository.id],
      },
    });
    fixture = {
      ...base,
      requirementId: requirement.id,
      featureIds: [],
      designDocIds: [],
      baselineIds: [],
      taskIds: [],
      taskTitles: [],
    };
  });

  test('derives each stage only after predecessor approval and keeps rework on the original node', async ({ page }, testInfo) => {
    test.setTimeout(240_000);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await login(page, fixture.owner, fixture.project.id);
    await page.goto('/#/graph');

    await expectTopology(page, fixture, ['requirement_analysis_phase'], 0);
    await expectNodeState(page, 'requirement_analysis_phase', fixture.requirementId, 'available');
    await expect(page.getByTestId('workflow-stage-design')).toBeDisabled();

    await claimStageWork(
      fixture.owner,
      fixture.project.id,
      'analysis',
      fixture.requirementId,
    );
    await refreshGraph(page);
    await expectBusyWorkerAnimation(
      await expectNodeState(page, 'requirement_analysis_phase', fixture.requirementId, 'available'),
    );

    const firstAnalysis = await submitWorkflowStage(fixture.owner, fixture.requirementId, 'analysis');
    await refreshGraph(page);
    await expectNodeState(page, 'requirement_analysis_phase', fixture.requirementId, 'pending_review');
    await submitReviewDecision(
      fixture.stageReviewer,
      firstAnalysis.reviewRound.id,
      'changes_requested',
      '补充边界条件后重新提交',
    );
    await expectTopology(page, fixture, ['requirement_analysis_phase'], 0);
    await expectErrorWorkerAnimation(
      await expectNodeState(page, 'requirement_analysis_phase', fixture.requirementId, 'changes_requested'),
    );

    const current = await apiCall<{ version: number; markdown: string }>(
      'GET',
      `/requirements/${fixture.requirementId}`,
      { actor: fixture.owner },
    );
    await apiCall('PATCH', `/requirements/${fixture.requirementId}`, {
      actor: fixture.owner,
      body: {
        expectedVersion: current.version,
        markdown: `${current.markdown}\n- Rework boundary clarified`,
      },
    });
    await approveWorkflowStage(
      fixture.owner,
      fixture.stageReviewer,
      fixture.requirementId,
      'analysis',
    );
    await expectCelebrateWorkerAnimation(
      await expectNodeState(page, 'requirement_analysis_phase', fixture.requirementId, 'approved'),
    );
    await expectTopology(
      page,
      fixture,
      ['requirement_analysis_phase', 'requirement_design_phase'],
      1,
    );
    await expectNodeState(page, 'requirement_analysis_phase', fixture.requirementId, 'approved');
    await expectNodeState(page, 'requirement_design_phase', fixture.requirementId, 'available');

    await createDesignFacts(fixture);
    await expectTopology(
      page,
      fixture,
      ['requirement_analysis_phase', 'requirement_design_phase'],
      1,
    );
    await approveWorkflowStage(fixture.owner, fixture.stageReviewer, fixture.requirementId, 'design');
    await expectTopology(
      page,
      fixture,
      ['requirement_analysis_phase', 'requirement_design_phase', 'task_split_phase'],
      2,
    );
    await expectNodeState(page, 'requirement_design_phase', fixture.requirementId, 'approved');
    await expectNodeState(page, 'task_split_phase', fixture.requirementId, 'available');

    await createTaskDrafts(fixture);
    await expectTopology(
      page,
      fixture,
      ['requirement_analysis_phase', 'requirement_design_phase', 'task_split_phase'],
      2,
    );
    await approveWorkflowStage(fixture.owner, fixture.stageReviewer, fixture.requirementId, 'split');
    await expectTopology(
      page,
      fixture,
      ['requirement_analysis_phase', 'requirement_design_phase', 'task_split_phase', 'task', 'task'],
      4,
    );
    for (const taskId of fixture.taskIds) await expectNodeState(page, 'task', taskId, 'available');

    await deliverTask(fixture, fixture.taskIds[0], 0);
    await expectTopology(page, fixture, [
      'requirement_analysis_phase', 'requirement_design_phase', 'task_split_phase',
      'task', 'verification_phase', 'acceptance_phase', 'task',
    ], 6);
    for (const entityType of ['task', 'verification_phase', 'acceptance_phase']) {
      await expectNodeState(page, entityType, fixture.taskIds[0], 'approved');
    }
    await expectNodeState(page, 'task', fixture.taskIds[1], 'available');

    await deliverTask(fixture, fixture.taskIds[1], 1);
    const finalCanvas = await expectTopology(page, fixture, [
      'requirement_analysis_phase', 'requirement_design_phase', 'task_split_phase',
      'task', 'verification_phase', 'acceptance_phase',
      'task', 'verification_phase', 'acceptance_phase',
    ], 8);
    expect(finalCanvas.nodes).toHaveLength(3 + 3 * fixture.taskIds.length);
    expect(finalCanvas.nodes.find((node) => node.entityType === 'requirement_analysis_phase')?.seq)
      .toBeGreaterThan(0);
    for (const taskId of fixture.taskIds) {
      for (const entityType of ['task', 'verification_phase', 'acceptance_phase']) {
        await expectNodeState(page, entityType, taskId, 'approved');
      }
      const testNode = finalCanvas.nodes.find((node) => (
        node.entityType === 'verification_phase' && node.entityId === taskId
      ));
      expect(testNode?.workflow?.metrics).toContainEqual(expect.objectContaining({ key: 'testCases', value: 2 }));
    }
    await expectStrictWorkflowLanguage(page);
    await expectNodeState(page, 'requirement_analysis_phase', fixture.requirementId, 'approved');
    await expect(page.getByTestId(nodeTestId('requirement_analysis_phase', fixture.requirementId))).toContainText('REQ-');
    await expectNodeState(page, 'task', fixture.taskIds[0], 'approved');
    await expect(page.getByTestId(nodeTestId('task', fixture.taskIds[0]))).toContainText('TASK-');
    await page.getByRole('button', { name: '适应可读视图', exact: true }).click();
    await page.waitForTimeout(450);
    await expectReadableVisibleNodes(page, '最终六阶段画布', 175);
    await attachScreenshot(page, testInfo, 'strict-six-stage-final-topology');
  });

  test('keeps the final 3 + 3N office canvas usable at desktop and 390px', async ({ browser }, testInfo) => {
    test.setTimeout(240_000);
    await exerciseViewport(browser, fixture, { width: 1280, height: 800 }, 'desktop', testInfo);
    await exerciseViewport(browser, fixture, { width: 390, height: 844 }, 'mobile', testInfo);
  });
});
