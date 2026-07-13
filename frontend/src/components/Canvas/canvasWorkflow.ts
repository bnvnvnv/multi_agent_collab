import type { CanvasFilter } from '../../state/canvas';
import { statusTone } from '../../utils/status';
import { workflowStageReviewState } from '../../utils/stageReview';
import type { EntityNodeData } from './canvasMapping';

/** Filters the main workflow by review truth; evidence and execution remain qualifiers. */
export function matchesWorkflowCanvasFilter(data: EntityNodeData, filter: CanvasFilter): boolean {
  if (filter === 'all') return true;
  const evidenceStatus = (data.status ?? '').toLowerCase();
  const reviewState = workflowStageReviewState(data.review, evidenceStatus);
  const workers = data.workers ?? data.workflow?.workers ?? [];
  const hasActiveExecution = workers.some((worker) => worker.state === 'busy');
  if (filter === 'red') {
    return reviewState === 'changes_requested'
      || statusTone(evidenceStatus) === 'red'
      || (data.aggregatedStatus ?? '').toLowerCase() === 'red';
  }
  if (filter === 'review') return reviewState === 'pending_review';
  if (filter === 'ready') return reviewState === 'available';
  if (hasActiveExecution) return true;
  return reviewState !== 'pending_review' && statusTone(evidenceStatus) === 'yellow';
}

/** Cold-start instructions copied to an isolated Agent from the empty canvas. */
export const SPLIT_PROMPT = `请阅读本项目的协作平台技能文档（skill/），使用平台 API 完成：
1. 领取需求分析，完成并提交对抗审核；只有审核通过后，才领取需求设计；
2. 在需求设计阶段产出版本化功能点、设计文档和冻结契约，审核通过后再领取任务拆分；
3. 在任务拆分阶段创建开发任务，声明每个任务覆盖的一个或多个功能点、边界、测试要求和验收标准；
4. 拆分审核通过后，各开发任务才可分别领取，并依次完成代码编写、测试、验收及各阶段对抗审核。项目与鉴权信息见环境变量。`;
