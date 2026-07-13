import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ChangeSet, ListResponse, Review, TestRun } from '../../api/types';
import EvidenceChain, {
  hasApprovedDevelopmentReview,
  taskStageReviews,
} from './EvidenceChain';

const taskId = 'task-a';

function review(input: Partial<Review> & Pick<Review, 'id' | 'targetType' | 'targetId' | 'status'>): Review {
  return {
    reviewRoundId: `round-${input.id}`,
    projectId: 'project-a',
    ...input,
  };
}

function list<T>(items: T[]): ListResponse<T> {
  return { items, total: items.length, page: 1, pageSize: 100 };
}

function changeset(input: Partial<ChangeSet> = {}): ChangeSet {
  return {
    id: 'changeset-current',
    seq: 9,
    projectId: 'project-a',
    taskId,
    branch: 'feature/payment',
    diffSummary: '实现支付接口',
    status: 'submitted',
    ...input,
  };
}

describe('EvidenceChain development stage review', () => {
  it('separates Task stage reviews from legacy and ChangeSet review records', () => {
    const reviews = [
      review({
        id: 'development-review', targetType: 'task', targetId: taskId,
        targetStage: 'development', status: 'approved',
      }),
      review({
        id: 'legacy-task-review', targetType: 'task', targetId: taskId,
        targetStage: null, status: 'approved',
      }),
      review({
        id: 'changeset-review', targetType: 'changeset', targetId: 'changeset-current', status: 'approved',
      }),
      review({
        id: 'other-task-review', targetType: 'task', targetId: 'task-b',
        targetStage: 'development', status: 'approved',
      }),
    ];

    expect(taskStageReviews(reviews, taskId).map((item) => item.id)).toEqual(['development-review']);
  });

  it('does not treat verification or acceptance approval as code-writing approval', () => {
    const active = changeset();
    const acceptance = review({
      id: 'acceptance-review', targetType: 'task', targetId: taskId,
      targetStage: 'acceptance', status: 'approved',
    });
    const development = review({
      id: 'development-review', targetType: 'task', targetId: taskId,
      targetStage: 'development', status: 'approved',
    });
    const activeLegacyReview = review({
      id: 'changeset-review', targetType: 'changeset', targetId: active.id, status: 'approved',
    });

    expect(hasApprovedDevelopmentReview(taskId, [acceptance])).toBe(false);
    expect(hasApprovedDevelopmentReview(taskId, [acceptance, development])).toBe(true);
    expect(hasApprovedDevelopmentReview(taskId, [activeLegacyReview])).toBe(false);
    expect(hasApprovedDevelopmentReview(taskId, [])).toBe(false);
  });

  it('renders the single development audit outside the ChangeSet compatibility group', () => {
    const active = changeset();
    const run: TestRun = {
      id: 'run-a', projectId: 'project-a', testCaseId: 'case-a', taskId,
      changesetId: active.id, status: 'passed', actualResult: '通过',
    };
    const reviews = [
      review({
        id: 'development-review', targetType: 'task', targetId: taskId,
        targetStage: 'development', status: 'approved', comments: '代码编写阶段审核通过',
      }),
      review({
        id: 'changeset-review', targetType: 'changeset', targetId: active.id,
        status: 'approved', comments: '历史 ChangeSet 评审',
      }),
    ];
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    });
    client.setQueryData(['task-related', taskId, 'changesets'], list([active]));
    client.setQueryData(['task-related', taskId, 'test-runs'], list([run]));
    client.setQueryData(['task-related', taskId, 'issues'], { taskId, items: [] });
    client.setQueryData(['task-related', taskId, 'all-reviews'], reviews);

    const markup = renderToStaticMarkup(
      <QueryClientProvider client={client}>
        <EvidenceChain taskId={taskId} taskStatus="done" />
      </QueryClientProvider>,
    );

    expect(markup).toContain('阶段对抗审核（1）');
    expect(markup).toContain('代码编写 · 代码编写阶段审核通过');
    expect(markup).toContain('历史兼容评审（1）');
    expect(markup).toContain('历史 ChangeSet 评审');
    expect(markup).toContain('代码编写审核已通过');
    expect(markup.match(/代码编写阶段审核通过/g)).toHaveLength(1);
  });
});
