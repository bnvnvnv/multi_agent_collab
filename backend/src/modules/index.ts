import type { Express } from 'express';
import { authMiddleware } from '../common/auth.js';
import { publicAuthRouter, authRouter } from './auth/auth.controller.js';
import { projectRouter } from './project/project.controller.js';
import { requirementRouter } from './requirement/requirement.controller.js';
import { featureRouter } from './feature/feature.controller.js';
import { designRouter } from './design/design.controller.js';
import { contractRouter } from './contract/contract.controller.js';
import { taskRouter } from './task/task.controller.js';
import { changesetRouter } from './changeset/changeset.controller.js';
import { testingRouter } from './testing/testing.controller.js';
import { reviewRouter } from './review/review.controller.js';
import { issueRouter } from './issue/issue.controller.js';
import { changeRequestRouter } from './change-request/change-request.controller.js';
import { conflictRouter } from './conflict/conflict.controller.js';

const BASE = '/api/v1';

/** 各业务模块挂载。/accounts 注册无需鉴权，其余全部经 authMiddleware。 */
export function registerModules(app: Express): void {
  app.use(BASE, publicAuthRouter);
  app.use(BASE, authMiddleware);
  app.use(BASE, authRouter);
  app.use(BASE, projectRouter);
  // Phase 3: requirements/features/designs/contracts/tasks/workflow
  app.use(BASE, requirementRouter);
  app.use(BASE, featureRouter);
  app.use(BASE, designRouter);
  app.use(BASE, contractRouter);
  app.use(BASE, taskRouter);
  // Phase 4: changesets/tests/reviews/issues/change-requests/conflicts
  app.use(BASE, changesetRouter);
  app.use(BASE, testingRouter);
  app.use(BASE, reviewRouter);
  app.use(BASE, issueRouter);
  app.use(BASE, changeRequestRouter);
  app.use(BASE, conflictRouter);
  // Phase 5: graph/canvas/timeline/agent-context/events/splitting/test-env
}
