import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { expandControlledWorkflowStageRoute } from './openapi-route-expansion.mjs';

const canonicalSource = `
function registerScopeRoutes(scopeType) {
  const prefix = scopeType === 'requirement'
    ? '/requirements/:requirementId/stages/:stage'
    : '/tasks/:taskId/stages/:stage';
}
registerScopeRoutes('requirement');
registerScopeRoutes('task');
`;

function input(overrides = {}) {
  return {
    relativeFile: 'backend/src/modules/review/workflow-stage-review.controller.ts',
    receiverName: 'workflowStageReviewRouter',
    enclosingFunctionName: 'registerScopeRoutes',
    expressionName: 'prefix',
    templateHead: '',
    suffix: '/submit-review',
    method: 'post',
    sourceText: canonicalSource,
    ...overrides,
  };
}

test('expands only the canonical Requirement/Task stage factory', () => {
  assert.deepEqual(expandControlledWorkflowStageRoute(input()), [
    '/requirements/:requirementId/stages/:stage/submit-review',
    '/tasks/:taskId/stages/:stage/submit-review',
  ]);
  assert.deepEqual(expandControlledWorkflowStageRoute(input({
    suffix: '/review-summary',
    method: 'get',
  })), [
    '/requirements/:requirementId/stages/:stage/review-summary',
    '/tasks/:taskId/stages/:stage/review-summary',
  ]);
});

test('rejects unknown suffixes and method mismatches', () => {
  assert.equal(expandControlledWorkflowStageRoute(input({ suffix: '/delete-all' })), null);
  assert.equal(expandControlledWorkflowStageRoute(input({ method: 'get' })), null);
});

test('rejects other files, receivers, functions, expressions, and template heads', () => {
  for (const overrides of [
    { relativeFile: 'backend/src/modules/other.controller.ts' },
    { receiverName: 'otherRouter' },
    { enclosingFunctionName: 'otherFactory' },
    { expressionName: 'otherPrefix' },
    { templateHead: '/hidden' },
  ]) {
    assert.equal(expandControlledWorkflowStageRoute(input(overrides)), null);
  }
});

test('rejects changed prefixes or incomplete/additional registrations', () => {
  assert.equal(expandControlledWorkflowStageRoute(input({
    sourceText: canonicalSource.replace('/tasks/:taskId/stages/:stage', '/tasks/:taskId/unsafe/:stage'),
  })), null);
  assert.equal(expandControlledWorkflowStageRoute(input({
    sourceText: canonicalSource.replace("registerScopeRoutes('task');", ''),
  })), null);
  assert.equal(expandControlledWorkflowStageRoute(input({
    sourceText: `${canonicalSource}\nregisterScopeRoutes('feature');`,
  })), null);
});

test('OpenAPI exposes the six-stage routes and exact assignment kinds', () => {
  const openapi = fs.readFileSync(
    new URL('../docs/spec/03_backend/05_OPENAPI.yaml', import.meta.url),
    'utf8',
  );
  for (const operationId of [
    'submitRequirementWorkflowStageReview',
    'getRequirementWorkflowStageReviewSummary',
    'getRequirementWorkflowStageGate',
    'submitTaskWorkflowStageReview',
    'getTaskWorkflowStageReviewSummary',
    'getTaskWorkflowStageGate',
    'getWorkflowStageReviewContext',
  ]) {
    assert.match(openapi, new RegExp(`operationId: ${operationId}\\b`));
  }
  const kindBlock = openapi.match(/    WorkAssignmentKind:[\s\S]*?(?=\n    WorkItem:)/)?.[0];
  assert.ok(kindBlock, 'WorkAssignmentKind schema must exist');
  for (const kind of [
    'requirement_analysis',
    'requirement_design',
    'requirement_split',
    'task_development',
    'task_verification',
    'task_acceptance',
  ]) {
    assert.match(kindBlock, new RegExp(`\\b${kind}\\b`));
  }
  assert.doesNotMatch(
    kindBlock,
    /\b(?:task_test|verification_stage_close|acceptance_stage_close|task_complete)\b/,
  );
});
