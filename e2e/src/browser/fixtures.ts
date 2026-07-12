import crypto from 'node:crypto';
import { expect, type Page, type TestInfo } from '@playwright/test';
import { BROWSER_API_URL } from './config.js';

export interface BrowserActor {
  accountId: string;
  displayName: string;
  apiKey: string;
  scopes: string[];
}

interface ApiOptions {
  actor?: BrowserActor;
  body?: unknown;
}

export async function apiCall<T>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  options: ApiOptions = {},
): Promise<T> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (options.actor) headers.authorization = `Bearer ${options.actor.apiKey}`;
  if (method === 'POST') headers['idempotency-key'] = crypto.randomUUID();
  const response = await fetch(`${BROWSER_API_URL}${path}`, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const raw = await response.text();
  const envelope = raw ? JSON.parse(raw) as Record<string, unknown> : null;
  const body = envelope && envelope.success === true && 'data' in envelope ? envelope.data : envelope;
  if (!response.ok) {
    throw new Error(`${method} ${path} -> ${response.status}: ${JSON.stringify(body)}`);
  }
  return body as T;
}

export async function registerHuman(label: string): Promise<BrowserActor> {
  const displayName = `${label}-${crypto.randomBytes(4).toString('hex')}`;
  const result = await apiCall<{
    account: { id: string; displayName: string };
    apiKey: { rawKey: string; scopes: string[] };
  }>('POST', '/accounts', { body: { displayName } });
  return {
    accountId: result.account.id,
    displayName: result.account.displayName,
    apiKey: result.apiKey.rawKey,
    scopes: result.apiKey.scopes,
  };
}

export async function createProject(owner: BrowserActor, label: string): Promise<{ id: string; name: string }> {
  const name = `${label}-${crypto.randomBytes(4).toString('hex')}`;
  return apiCall('POST', '/projects', {
    actor: owner,
    body: { name, description: 'Playwright browser gate' },
  });
}

export async function addProjectMember(
  owner: BrowserActor,
  projectId: string,
  member: BrowserActor,
  role: 'maintainer' | 'developer' | 'reviewer',
): Promise<void> {
  await apiCall('POST', `/projects/${projectId}/members`, {
    actor: owner,
    body: { accountId: member.accountId, role },
  });
  const projectKey = await apiCall<{ rawKey: string; scopes: string[] }>('POST', '/api-keys', {
    actor: member,
    body: {
      name: `browser-${role}-project-key-${crypto.randomBytes(4).toString('hex')}`,
      scopes: member.scopes,
      projectIds: [projectId],
      expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
    },
  });
  if (!projectKey.rawKey) throw new Error('项目范围 Human Key 未返回一次性明文');
  member.apiKey = projectKey.rawKey;
  member.scopes = projectKey.scopes;
}

export async function submitReviewDecision(
  reviewer: BrowserActor,
  reviewRoundId: string,
  status: 'approved' | 'changes_requested' | 'rejected' = 'approved',
): Promise<void> {
  await apiCall('POST', '/reviews', {
    actor: reviewer,
    body: { reviewRoundId, status },
  });
}

export async function approveFeatureStage(
  submitter: BrowserActor,
  reviewer: BrowserActor,
  featureId: string,
  stage: 'feature' | 'design',
): Promise<void> {
  const submitted = await apiCall<{ reviewRound: { id: string } }>(
    'POST',
    `/features/${featureId}/stages/${stage}/submit-review`,
    { actor: submitter, body: {} },
  );
  await submitReviewDecision(reviewer, submitted.reviewRound.id);
  const summary = await apiCall<{
    review: { effectiveStatus: string | null; isCurrent: boolean };
  }>('GET', `/features/${featureId}/stages/${stage}/review-summary`, { actor: submitter });
  expect(summary.review).toMatchObject({ effectiveStatus: 'approved', isCurrent: true });
}

export async function login(page: Page, actor: BrowserActor, projectId: string): Promise<void> {
  await page.goto('/#/login');
  await page.locator('#login-key').fill(actor.apiKey);
  await page.getByRole('button', { name: '进入系统', exact: true }).click();
  await expect(page.locator('.topbar__user')).toHaveText(actor.displayName);
  const project = page.getByRole('combobox', { name: '选择项目' });
  await expect(project.locator(`option[value="${projectId}"]`)).toHaveCount(1);
  await project.selectOption(projectId);
}

export async function attachScreenshot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  const outputPath = testInfo.outputPath(`${name}.png`);
  await page.screenshot({ path: outputPath, fullPage: true });
  await testInfo.attach(name, { path: outputPath, contentType: 'image/png' });
}

export async function getNodeTransform(page: Page, testId: string): Promise<string> {
  return page.getByTestId(testId).evaluate((element) =>
    element.closest('.react-flow__node')?.getAttribute('style') ?? '',
  );
}
