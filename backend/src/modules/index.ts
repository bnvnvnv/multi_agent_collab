import type { Express } from 'express';

/** 各业务模块在此挂载（Phase 2+ 逐个加入）。 */
export function registerModules(_app: Express): void {
  // Phase 2: auth/accounts/api-keys/projects
  // Phase 3: requirements/features/designs/contracts/tasks/workflow
  // Phase 4: changesets/tests/reviews/issues/change-requests/conflicts
  // Phase 5: graph/canvas/timeline/agent-context/events/splitting/test-env
}
