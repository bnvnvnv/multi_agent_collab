import crypto from 'node:crypto';
import { expect, type Page, type TestInfo } from '@playwright/test';
import { BROWSER_API_URL } from './config.js';

export interface BrowserActor {
  accountId: string;
  apiKeyId: string;
  displayName: string;
  apiKey: string;
  scopes: string[];
}

export type RequirementWorkflowStage = 'analysis' | 'design' | 'split';
export type TaskWorkflowStage = 'development' | 'verification' | 'acceptance';
export type WorkflowStage = RequirementWorkflowStage | TaskWorkflowStage;

export interface BrowserGitFixture {
  remoteUrl: string;
  branch: string;
  headCommitSha: string;
  changedFile: string;
}

export interface BrowserWorkflowFixture {
  owner: BrowserActor;
  evidenceReviewer: BrowserActor;
  stageReviewer: BrowserActor;
  tester: BrowserActor;
  acceptanceReviewer: BrowserActor;
  project: { id: string; name: string };
  repository: { id: string };
  git: BrowserGitFixture;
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

export function getBrowserGitFixture(): BrowserGitFixture {
  const fixture = {
    remoteUrl: process.env.BROWSER_GIT_REMOTE_URL,
    branch: process.env.BROWSER_GIT_BRANCH,
    headCommitSha: process.env.BROWSER_GIT_HEAD_COMMIT_SHA,
    changedFile: process.env.BROWSER_GIT_CHANGED_FILE,
  };
  for (const [key, value] of Object.entries(fixture)) {
    if (!value) throw new Error(`浏览器 Git fixture 缺少 ${key}`);
  }
  return fixture as BrowserGitFixture;
}

export async function registerHuman(label: string): Promise<BrowserActor> {
  const displayName = `${label}-${crypto.randomBytes(4).toString('hex')}`;
  const result = await apiCall<{
    account: { id: string; displayName: string };
    apiKey: { id: string; rawKey: string; scopes: string[] };
  }>('POST', '/accounts', { body: { displayName } });
  return {
    accountId: result.account.id,
    apiKeyId: result.apiKey.id,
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
  role: 'maintainer' | 'developer' | 'reviewer' | 'tester',
): Promise<void> {
  await apiCall('POST', `/projects/${projectId}/members`, {
    actor: owner,
    body: { accountId: member.accountId, role },
  });
  const projectKey = await apiCall<{ id: string; rawKey: string; scopes: string[] }>('POST', '/api-keys', {
    actor: member,
    body: {
      name: `browser-${role}-project-key-${crypto.randomBytes(4).toString('hex')}`,
      scopes: member.scopes,
      projectIds: [projectId],
      expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
    },
  });
  if (!projectKey.rawKey) throw new Error('项目范围 Human Key 未返回一次性明文');
  member.apiKeyId = projectKey.id;
  member.apiKey = projectKey.rawKey;
  member.scopes = projectKey.scopes;
}

export async function createBrowserWorkflowFixture(label: string): Promise<BrowserWorkflowFixture> {
  const owner = await registerHuman(`${label}-owner`);
  const evidenceReviewer = await registerHuman(`${label}-evidence-reviewer`);
  const stageReviewer = await registerHuman(`${label}-stage-reviewer`);
  const tester = await registerHuman(`${label}-tester`);
  const acceptanceReviewer = await registerHuman(`${label}-acceptance-reviewer`);
  const project = await createProject(owner, label);
  await Promise.all([
    addProjectMember(owner, project.id, evidenceReviewer, 'reviewer'),
    addProjectMember(owner, project.id, stageReviewer, 'reviewer'),
    addProjectMember(owner, project.id, tester, 'tester'),
    addProjectMember(owner, project.id, acceptanceReviewer, 'reviewer'),
  ]);
  const git = getBrowserGitFixture();
  const repository = await apiCall<{ id: string }>('POST', '/repositories', {
    actor: owner,
    body: {
      projectId: project.id,
      name: `${label}-repository-${crypto.randomBytes(3).toString('hex')}`,
      gitUrl: git.remoteUrl,
      defaultBranch: 'main',
    },
  });
  return { owner, evidenceReviewer, stageReviewer, tester, acceptanceReviewer, project, repository, git };
}

export async function submitReviewDecision(
  reviewer: BrowserActor,
  reviewRoundId: string,
  status: 'approved' | 'changes_requested' | 'rejected' = 'approved',
  comments?: string,
): Promise<void> {
  await apiCall('POST', '/reviews', {
    actor: reviewer,
    body: { reviewRoundId, status, ...(comments ? { comments } : {}) },
  });
}

function workflowResource(stage: WorkflowStage): 'requirements' | 'tasks' {
  return ['analysis', 'design', 'split'].includes(stage) ? 'requirements' : 'tasks';
}

export async function submitWorkflowStage(
  actor: BrowserActor,
  scopeId: string,
  stage: WorkflowStage,
): Promise<{ reviewRound: { id: string }; scopeType: string; scopeId: string; stage: WorkflowStage }> {
  return apiCall('POST', `/${workflowResource(stage)}/${scopeId}/stages/${stage}/submit-review`, {
    actor,
    body: {},
  });
}

export async function approveWorkflowStage(
  submitter: BrowserActor,
  reviewer: BrowserActor,
  scopeId: string,
  stage: WorkflowStage,
): Promise<void> {
  const submitted = await submitWorkflowStage(submitter, scopeId, stage);
  await submitReviewDecision(reviewer, submitted.reviewRound.id);
  const summary = await apiCall<{
    review: { effectiveStatus: string | null; isCurrent: boolean };
  }>('GET', `/${workflowResource(stage)}/${scopeId}/stages/${stage}/review-summary`, { actor: submitter });
  expect(summary.review).toMatchObject({ effectiveStatus: 'approved', isCurrent: true });
}

export async function claimStageWork(
  actor: BrowserActor,
  projectId: string,
  workType: 'analysis' | 'design' | 'split' | 'test' | 'acceptance',
  targetId: string,
): Promise<{ claim: { assignmentId: string }; item: { extra?: Record<string, unknown> } }> {
  return apiCall('POST', '/agent/work-queue/claim-next', {
    actor,
    body: { projectId, workTypes: [workType], targetId },
  });
}

export async function approveReviewableEntity(
  submitter: BrowserActor,
  reviewer: BrowserActor,
  resource: 'design-docs' | 'contracts',
  id: string,
): Promise<void> {
  const submitted = await apiCall<{ reviewRound: { id: string } }>(
    'POST',
    `/${resource}/${id}/submit-review`,
    { actor: submitter, body: {} },
  );
  await submitReviewDecision(reviewer, submitted.reviewRound.id);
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
