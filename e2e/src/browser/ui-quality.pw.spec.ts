import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Browser, type Locator, type Page, type TestInfo } from '@playwright/test';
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
  featureId: string;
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
  const feature = await apiCall<{ id: string }>('POST', '/features', {
    actor,
    body: {
      projectId: project.id,
      requirementIds: [requirement.id],
      title: 'Responsive quality feature',
      markdown: '## Responsive quality feature',
      structuredJson: { qualityGate: true },
    },
  });
  const reviewer = await registerHuman('browser-ui-quality-reviewer');
  await addProjectMember(actor, project.id, reviewer, 'reviewer');
  const requirementSubmission = await apiCall<{ reviewRound: { id: string } }>(
    'POST',
    `/requirements/${requirement.id}/submit-review`,
    { actor, body: {} },
  );
  await submitReviewDecision(reviewer, requirementSubmission.reviewRound.id);
  await approveFeatureStage(actor, reviewer, feature.id, 'feature');
  return { actor, projectId: project.id, requirementId: requirement.id, featureId: feature.id };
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
  await expect(stages).toHaveCount(6);
  await expectElementInsideViewport(rail, viewportWidth, `${label} 六阶段导航`);

  for (const phase of ['requirement', 'feature', 'design', 'development', 'verification', 'acceptance']) {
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
  expect(overlayBoxes!.toolbarBottom, `${label} 工具栏遮挡六阶段导航`)
    .toBeLessThanOrEqual(overlayBoxes!.railTop + 1);

  await page.getByTestId('workflow-stage-acceptance').click();
  const acceptance = page.getByTestId(`canvas-node-acceptance_phase-${fixture.featureId}`);
  await expect(acceptance).toBeVisible();
  await expect(acceptance).toBeInViewport();

  await page.getByTestId('workflow-stage-requirement').click();
  const requirement = page.getByTestId(`canvas-node-requirement-${fixture.requirementId}`);
  await expect(requirement).toBeVisible();
  await expect(requirement).toBeInViewport();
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
    await expectWorkflowRailQuality(page, fixture, viewport.width, `${kind} canvas`);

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

test('desktop and mobile release quality gates', async ({ browser }, testInfo) => {
  const fixture = await createQualityFixture();
  await exerciseViewport(browser, fixture, { width: 1280, height: 800 }, 'desktop', testInfo);
  await exerciseViewport(browser, fixture, { width: 390, height: 844 }, 'mobile', testInfo);
});
