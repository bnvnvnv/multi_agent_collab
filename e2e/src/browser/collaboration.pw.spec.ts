import { expect, test } from '@playwright/test';
import {
  addProjectMember,
  apiCall,
  approveFeatureStage,
  attachScreenshot,
  createProject,
  getNodeTransform,
  login,
  registerHuman,
  submitReviewDecision,
} from './fixtures.js';

test('two human browser sessions collaborate without losing drafts or graph updates', async ({ browser }, testInfo) => {
  const humanA = await registerHuman('browser-collab-a');
  const humanB = await registerHuman('browser-collab-b');
  const project = await createProject(humanA, 'browser-collaboration');
  await addProjectMember(humanA, project.id, humanB, 'maintainer');

  const requirement = await apiCall<{ id: string }>('POST', '/requirements', {
    actor: humanA,
    body: {
      projectId: project.id,
      title: 'Browser collaboration requirement',
      markdown: '# Browser collaboration requirement',
      structuredJson: {},
    },
  });
  const feature = await apiCall<{ id: string }>('POST', '/features', {
    actor: humanA,
    body: {
      projectId: project.id,
      requirementIds: [requirement.id],
      title: 'Realtime editing feature',
      markdown: '## Realtime editing feature',
    },
  });
  const requirementSubmission = await apiCall<{ reviewRound: { id: string } }>(
    'POST',
    `/requirements/${requirement.id}/submit-review`,
    { actor: humanA, body: {} },
  );
  await submitReviewDecision(humanB, requirementSubmission.reviewRound.id);
  await approveFeatureStage(humanA, humanB, feature.id, 'feature');
  const initialContent = '# Collaborative design\nShared baseline\nClosing baseline';
  const design = await apiCall<{ id: string; version: number }>('POST', '/design-docs', {
    actor: humanA,
    body: {
      projectId: project.id,
      featureIds: [feature.id],
      title: 'Collaborative design',
      markdown: initialContent,
      structuredJson: {},
    },
  });

  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  try {
    await login(pageA, humanA, project.id);
    await login(pageB, humanB, project.id);
    const deepLink = `/#/graph?e=${encodeURIComponent(`design:${design.id}`)}`;
    await pageA.goto(deepLink);
    await pageB.goto(deepLink);

    await expect(pageA.getByTestId('document-content')).toContainText('Collaborative design');
    await expect(pageB.getByTestId('document-content')).toContainText('Collaborative design');
    await expect(pageA.getByTestId('online-participant-count')).toContainText('2');
    await expect(pageB.getByTestId('online-participant-count')).toContainText('2');

    await pageA.getByRole('button', { name: '编辑', exact: true }).click();
    await expect(pageA.getByTestId('document-editor-textarea')).toBeVisible();
    await expect(pageB.getByTestId('document-editors')).toContainText('1 位协作者正在编辑');
    await expect(pageB.getByTestId('document-editors')).toHaveAttribute('title', new RegExp(humanA.displayName));
    await attachScreenshot(pageB, testInfo, 'collaboration-presence-lock');

    const firstSaved = '# Shared v2\nShared baseline\nClosing baseline';
    await pageA.getByTestId('document-editor-textarea').fill(firstSaved);
    await pageA.getByRole('button', { name: '保存', exact: true }).click();
    await expect(pageA.getByTestId('document-content')).toContainText('Shared v2');
    await expect(pageB.getByTestId('document-version')).toContainText(`v${design.version + 1}`);
    await expect(pageB.getByTestId('document-content')).toContainText('Shared v2');

    await pageA.getByRole('button', { name: '编辑', exact: true }).click();
    const restoredDraft = '# Shared v2\nDraft restored after refresh\nClosing baseline';
    await pageA.getByTestId('document-editor-textarea').fill(restoredDraft);
    await pageA.waitForTimeout(750);
    await pageA.reload({ waitUntil: 'domcontentloaded' });
    await pageA.getByRole('button', { name: '编辑', exact: true }).click();
    await expect(pageA.getByTestId('merge-notice')).toHaveText('已恢复本地草稿');
    await expect(pageA.getByTestId('document-editor-textarea')).toHaveValue(restoredDraft);
    await pageA.getByRole('button', { name: '保存', exact: true }).click();
    await expect(pageA.getByTestId('document-content')).toContainText('Draft restored after refresh');
    await expect(pageB.getByTestId('document-version')).toContainText(`v${design.version + 2}`);
    await expect(pageB.getByTestId('document-content')).toContainText('Draft restored after refresh');

    await pageA.getByRole('button', { name: '编辑', exact: true }).click();
    await pageB.getByRole('button', { name: '编辑', exact: true }).click();
    const nonOverlappingA = '# A changed heading\nDraft restored after refresh\nClosing baseline';
    const nonOverlappingB = '# Shared v2\nDraft restored after refresh\nB changed closing';
    await pageA.getByTestId('document-editor-textarea').fill(nonOverlappingA);
    await pageB.getByTestId('document-editor-textarea').fill(nonOverlappingB);
    await pageB.waitForTimeout(750);
    await pageA.getByRole('button', { name: '保存', exact: true }).click();
    await expect(pageA.getByTestId('document-content')).toContainText('A changed heading');
    await expect(pageB.getByTestId('document-version')).toContainText(`v${design.version + 3}`);
    await pageB.getByRole('button', { name: '保存', exact: true }).click();
    await expect(pageB.getByTestId('merge-notice')).toContainText(
      `已自动合并服务器 v${design.version + 3}`,
    );
    await expect(pageB.getByTestId('document-editor-textarea')).toHaveValue(
      '# A changed heading\nDraft restored after refresh\nB changed closing',
    );
    await attachScreenshot(pageB, testInfo, 'collaboration-diff3-auto-merge');
    await pageB.getByRole('button', { name: '保存', exact: true }).click();
    await expect(pageB.getByTestId('document-content')).toContainText('B changed closing');
    await expect(pageA.getByTestId('document-content')).toContainText('B changed closing');

    await pageA.getByRole('button', { name: '编辑', exact: true }).click();
    await pageB.getByRole('button', { name: '编辑', exact: true }).click();
    const overlappingA = '# A changed heading\nA overlapping edit\nB changed closing';
    const overlappingB = '# A changed heading\nB overlapping edit\nB changed closing';
    await pageA.getByTestId('document-editor-textarea').fill(overlappingA);
    await pageB.getByTestId('document-editor-textarea').fill(overlappingB);
    await pageB.waitForTimeout(750);
    await pageA.getByRole('button', { name: '保存', exact: true }).click();
    await expect(pageA.getByTestId('document-content')).toContainText('A overlapping edit');
    await expect(pageB.getByTestId('document-version')).toContainText(`v${design.version + 5}`);
    await pageB.getByRole('button', { name: '保存', exact: true }).click();
    await expect(pageB.getByTestId('merge-conflict')).toBeVisible();
    await expect(pageB.getByTestId('merge-conflict')).toContainText('A overlapping edit');
    await expect(pageB.getByTestId('merge-conflict')).toContainText('B overlapping edit');
    await expect(pageB.getByRole('button', { name: '确认合并结果' })).toBeDisabled();
    await expect(pageB.getByRole('button', { name: '保存', exact: true })).toHaveCount(0);
    const serverAfterConflict = await apiCall<{ markdown: string }>('GET', `/design-docs/${design.id}`, {
      actor: humanA,
    });
    expect(serverAfterConflict.markdown).toBe(overlappingA);
    await attachScreenshot(pageB, testInfo, 'collaboration-overlap-conflict');

    await pageB.getByRole('button', { name: '采用服务器版本' }).click();
    await pageB.getByRole('button', { name: '取消', exact: true }).click();
    await pageA.getByRole('button', { name: '关闭抽屉' }).click();
    await pageB.getByRole('button', { name: '关闭抽屉' }).click();
    const featureTestId = `canvas-node-feature-${feature.id}`;
    await expect(pageA.getByTestId(featureTestId)).toBeVisible();
    await expect(pageB.getByTestId(featureTestId)).toBeVisible();
    await pageA.waitForTimeout(1200);
    const before = await getNodeTransform(pageB, featureTestId);
    const box = await pageA.getByTestId(featureTestId).boundingBox();
    expect(box).not.toBeNull();
    const startedAt = Date.now();
    await pageA.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await pageA.mouse.down();
    await pageA.mouse.move(box!.x + box!.width / 2 + 120, box!.y + box!.height / 2 + 70, { steps: 10 });
    await pageA.mouse.up();
    await expect.poll(() => getNodeTransform(pageB, featureTestId), { timeout: 2000 }).not.toBe(before);
    expect(Date.now() - startedAt).toBeLessThanOrEqual(2000);
    await attachScreenshot(pageB, testInfo, 'collaboration-canvas-drag-synced');
  } finally {
    await Promise.allSettled([contextA.close(), contextB.close()]);
  }
});
