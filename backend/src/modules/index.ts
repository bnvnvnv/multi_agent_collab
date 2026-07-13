import type { Express } from 'express';
import { authMiddleware, readScopeMiddleware } from '../common/auth.js';
import {
  authenticatedRateLimitMiddleware,
  registrationRateLimitMiddleware,
} from '../common/rate-limit.js';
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
import { featureStageReviewRouter } from './review/feature-stage-review.controller.js';
import { workflowStageReviewRouter } from './review/workflow-stage-review.controller.js';
import { issueRouter } from './issue/issue.controller.js';
import { changeRequestRouter } from './change-request/change-request.controller.js';
import { conflictRouter } from './conflict/conflict.controller.js';
import { agentContextRouter } from './agent-context/agent-context.controller.js';
import { graphRouter } from './graph/graph.controller.js';
import { timelineRouter } from './graph/timeline.controller.js';
import { canvasRouter } from './canvas/canvas.controller.js';
import { eventsRouter, publicEventsRouter } from './events/events.controller.js';
import { splittingRouter } from './splitting/splitting.controller.js';
import { workQueueRouter } from './work-queue/work-queue.controller.js';
import { testEnvRouter } from './test-env/test-env.controller.js';
import { ciRouter } from './ci/ci.controller.js';
import { decisionRouter } from './decision/decision.controller.js';
import { auditRouter } from './audit/audit.controller.js';
import { runnerRouter } from './runner/runner.controller.js';
import { documentEditRouter } from './document-edit/document-edit.controller.js';
import { searchRouter } from './search/search.controller.js';

const BASE = '/api/v1';

/** 各业务模块挂载。/accounts 注册无需鉴权，其余全部经 authMiddleware。 */
export function registerModules(app: Express): void {
  app.use(BASE, registrationRateLimitMiddleware);
  app.use(BASE, publicAuthRouter);
  // SSE 端点挂在 authMiddleware 之前：浏览器 EventSource 用一次性 stream token 鉴权（处理器内完成）
  app.use(BASE, publicEventsRouter);
  app.use(BASE, authMiddleware);
  app.use(BASE, authenticatedRateLimitMiddleware);
  app.use(BASE, readScopeMiddleware);
  app.use(BASE, authRouter);
  app.use(BASE, auditRouter);
  app.use(BASE, runnerRouter);
  app.use(BASE, documentEditRouter);
  app.use(BASE, searchRouter);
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
  app.use(BASE, featureStageReviewRouter);
  app.use(BASE, workflowStageReviewRouter);
  app.use(BASE, issueRouter);
  app.use(BASE, changeRequestRouter);
  app.use(BASE, conflictRouter);
  // Phase 5: graph/canvas/timeline/agent-context/events/splitting/test-env
  app.use(BASE, agentContextRouter);
  app.use(BASE, graphRouter);
  app.use(BASE, timelineRouter);
  app.use(BASE, canvasRouter);
  app.use(BASE, eventsRouter);
  app.use(BASE, splittingRouter);
  // 统一任务池（UI 设计系统 §9.1：五工种 work-queue + claim-next）
  app.use(BASE, workQueueRouter);
  app.use(BASE, testEnvRouter);
  // Phase 11: CI 集成（09_CI_INTEGRATION：机器验证门）
  app.use(BASE, ciRouter);
  // Phase 13: 决策记录写入口（分布式 Agent 的平台外决策落库）
  app.use(BASE, decisionRouter);
}
