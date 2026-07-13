const WORKFLOW_CONTROLLER = 'backend/src/modules/review/workflow-stage-review.controller.ts';

const WORKFLOW_SUFFIX_METHODS = new Map([
  ['/submit-review', 'post'],
  ['/gate', 'get'],
  ['/review-summary', 'get'],
]);

function hasCanonicalPrefixDeclaration(sourceText) {
  return /const\s+prefix\s*=\s*scopeType\s*===\s*'requirement'\s*\?\s*'\/requirements\/:requirementId\/stages\/:stage'\s*:\s*'\/tasks\/:taskId\/stages\/:stage'\s*;/.test(sourceText);
}

function hasExactScopeRegistrations(sourceText) {
  const registrations = [...sourceText.matchAll(/\bregisterScopeRoutes\(\s*'([^']+)'\s*\)\s*;/g)]
    .map((match) => match[1])
    .sort();
  return registrations.length === 2
    && registrations[0] === 'requirement'
    && registrations[1] === 'task';
}

/**
 * Expand only the audited Requirement/Task workflow-stage route factory. Every other
 * dynamic Express route remains an integrity error in check-openapi-routes.mjs.
 */
export function expandControlledWorkflowStageRoute(input) {
  const expectedMethod = WORKFLOW_SUFFIX_METHODS.get(input.suffix);
  if (
    input.relativeFile !== WORKFLOW_CONTROLLER
    || input.receiverName !== 'workflowStageReviewRouter'
    || input.enclosingFunctionName !== 'registerScopeRoutes'
    || input.expressionName !== 'prefix'
    || input.templateHead !== ''
    || !expectedMethod
    || input.method !== expectedMethod
    || !hasCanonicalPrefixDeclaration(input.sourceText)
    || !hasExactScopeRegistrations(input.sourceText)
  ) {
    return null;
  }
  return [
    `/requirements/:requirementId/stages/:stage${input.suffix}`,
    `/tasks/:taskId/stages/:stage${input.suffix}`,
  ];
}
