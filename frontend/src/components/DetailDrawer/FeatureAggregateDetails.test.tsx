import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { CanvasData, CanvasDesignGateSummary, Task } from '../../api/types';
import {
  designGateDrawerTarget,
  FEATURE_WORK_ITEM_PAGE_SIZE,
  featureWorkItemSnapshotTotal,
  FeatureWorkItemList,
  mergeFeatureWorkItemPages,
  nextFeatureWorkItemPage,
  requirementDesignGatesFromCanvas,
  RequirementDesignGateList,
  taskEvidenceDrawerTarget,
} from './DetailDrawer';

const approvedReview = {
  rounds: 2,
  latestRound: 2,
  latestStatus: 'approved',
  effectiveStatus: 'approved',
  isCurrent: true,
  invalidReason: null,
};

function gates(): CanvasDesignGateSummary[] {
  return [
    {
      featureId: 'feature-checkout',
      featureSeq: 12,
      featureTitle: '结算入口',
      status: 'design_approved',
      review: approvedReview,
      designs: 2,
      contracts: 3,
    },
    {
      featureId: 'feature-payment',
      featureSeq: 13,
      featureTitle: '支付确认',
      status: 'context_stale',
      review: {
        ...approvedReview,
        rounds: 3,
        latestRound: 3,
        effectiveStatus: 'stale',
        isCurrent: false,
        invalidReason: { code: 'STAGE_REVIEW_STALE', message: '方案证据已经变化' },
      },
      designs: 1,
      contracts: 1,
    },
    {
      featureId: 'feature-refund',
      featureSeq: 14,
      featureTitle: '退款处理',
      status: 'changes_requested',
      review: {
        rounds: 1,
        latestRound: 1,
        latestStatus: 'changes_requested',
        effectiveStatus: 'changes_requested',
        isCurrent: true,
        invalidReason: null,
      },
      designs: 1,
      contracts: 0,
      issues: [
        { id: 'issue-design-1', seq: 71, severity: 'high', status: 'open' },
        { id: 'issue-design-2', seq: 72, severity: 'high', status: 'fixing' },
      ],
    },
  ];
}

function task(id: string, seq: number, title: string, status: string): Task {
  return {
    id,
    seq,
    projectId: 'project-a',
    title,
    status,
    version: 1,
  };
}

describe('feature aggregate drawer details', () => {
  it('hydrates folded design gates from the matching Requirement canvas root', () => {
    const expected = gates();
    const canvas = {
      canvasViewId: 'view-a',
      layoutType: 'layered',
      projectionRevision: 4,
      pageInfo: { total: 13, returned: 13, hasMore: false, nextLimit: null },
      nodes: [
        {
          id: 'canvas-requirement-a',
          entityType: 'requirement',
          entityId: 'requirement-a',
          label: '支付需求',
          status: 'draft',
          position: { x: 0, y: 0 },
          workflow: {
            phase: 'requirement',
            phaseLabel: '需求与方案设计',
            detailTarget: { entityType: 'requirement', entityId: 'requirement-a' },
            review: approvedReview,
            metrics: [],
            workers: [],
            designGates: expected,
          },
        },
      ],
      edges: [],
    } satisfies CanvasData;

    expect(requirementDesignGatesFromCanvas(canvas, 'requirement-a')).toBe(expected);
    expect(requirementDesignGatesFromCanvas(canvas, 'requirement-other')).toBeUndefined();
    expect(requirementDesignGatesFromCanvas(undefined, 'requirement-a')).toBeUndefined();
  });

  it('keeps every folded design gate distinguishable with review truth and evidence counts', () => {
    const markup = renderToStaticMarkup(
      <RequirementDesignGateList gates={gates()} onOpenFeature={vi.fn()} />,
    );

    expect(markup).toContain('功能点方案 Gate（3）');
    expect(markup).toContain('FEAT-12');
    expect(markup).toContain('结算入口');
    expect(markup).toContain('第 2 轮 · 文档 2 / 契约 3');
    expect(markup).toContain('批准已失效');
    expect(markup).toContain('方案证据已经变化');
    expect(markup).toContain('需修改');
    expect(markup).toContain('问题 2（ISS-71 等）');
    expect(markup).toContain('关联问题：ISS-71、ISS-72');
    expect(markup).toContain('aria-label="打开退款处理的方案设计评审"');
    expect(designGateDrawerTarget(gates()[1])).toMatchObject({
      entityType: 'feature',
      entityId: 'feature-payment',
      featureId: 'feature-payment',
      reviewStage: 'design',
    });
  });

  it('renders every Agent work item as an independent full evidence-chain entry', () => {
    const items = [
      task('task-api', 21, '实现支付 API', 'in_progress'),
      task('task-ui', 22, '实现支付界面', 'test_failed'),
    ];
    const markup = renderToStaticMarkup(
      <FeatureWorkItemList tasks={items} total={items.length} onOpenTask={vi.fn()} />,
    );

    expect(markup).toContain('Agent 工作项（已加载 2 / 共 2）');
    expect(markup).toContain('TASK-21');
    expect(markup).toContain('TASK-22');
    expect(markup).toContain('实现支付 API');
    expect(markup).toContain('实现支付界面');
    expect(markup.match(/完整证据链/g)).toHaveLength(4);
    expect(markup).toContain('aria-label="打开实现支付界面的完整证据链"');
    expect(taskEvidenceDrawerTarget(items[1])).toMatchObject({
      entityType: 'task',
      entityId: 'task-ui',
      taskId: 'task-ui',
      taskTab: 'evidence',
    });
  });

  it('paginates beyond 100 work items without presenting unloaded entries as visible', () => {
    const items = Array.from({ length: 101 }, (_, index) => task(
      `task-${index + 1}`,
      index + 1,
      `分页工作项 ${index + 1}`,
      'ready',
    ));
    const firstPage = {
      items: items.slice(0, FEATURE_WORK_ITEM_PAGE_SIZE),
      total: items.length,
      page: 1,
      pageSize: FEATURE_WORK_ITEM_PAGE_SIZE,
    };
    const secondPage = {
      items: items.slice(FEATURE_WORK_ITEM_PAGE_SIZE),
      total: items.length,
      page: 2,
      pageSize: FEATURE_WORK_ITEM_PAGE_SIZE,
    };

    expect(nextFeatureWorkItemPage(firstPage, [firstPage])).toBe(2);
    expect(nextFeatureWorkItemPage(secondPage, [firstPage, secondPage])).toBeUndefined();
    expect(mergeFeatureWorkItemPages([firstPage, secondPage])).toHaveLength(101);

    const concurrentFirstPage = { ...firstPage, total: 102 };
    const shiftedSecondPage = {
      ...secondPage,
      items: [firstPage.items.at(-1)!, ...secondPage.items],
      total: 103,
    };
    const finalSnapshotPage = {
      items: [task('task-final', 102, '分页工作项最终项', 'ready')],
      total: 103,
      page: 3,
      pageSize: FEATURE_WORK_ITEM_PAGE_SIZE,
    };
    expect(nextFeatureWorkItemPage(shiftedSecondPage, [concurrentFirstPage, shiftedSecondPage])).toBe(3);
    expect(nextFeatureWorkItemPage(finalSnapshotPage, [concurrentFirstPage, shiftedSecondPage, finalSnapshotPage]))
      .toBeUndefined();
    expect(mergeFeatureWorkItemPages([concurrentFirstPage, shiftedSecondPage, finalSnapshotPage])).toHaveLength(102);
    expect(featureWorkItemSnapshotTotal(
      [concurrentFirstPage, shiftedSecondPage, finalSnapshotPage],
      102,
    )).toBe(102);

    const partialMarkup = renderToStaticMarkup(
      <FeatureWorkItemList
        tasks={firstPage.items}
        total={items.length}
        hasMore
        onLoadMore={vi.fn()}
        onOpenTask={vi.fn()}
      />,
    );
    expect(partialMarkup).toContain('Agent 工作项（已加载 100 / 共 101）');
    expect(partialMarkup).toContain('加载更多（剩余 1）');
    expect(partialMarkup).not.toContain('分页工作项 101');

    const completeMarkup = renderToStaticMarkup(
      <FeatureWorkItemList
        tasks={mergeFeatureWorkItemPages([firstPage, secondPage])}
        total={items.length}
        onOpenTask={vi.fn()}
      />,
    );
    expect(completeMarkup).toContain('Agent 工作项（已加载 101 / 共 101）');
    expect(completeMarkup).toContain('分页工作项 101');
    expect(completeMarkup).not.toContain('加载更多');
  });
});
