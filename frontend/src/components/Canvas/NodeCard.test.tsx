import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { CanvasNodeDto } from '../../api/types';
import { isCanvasNodeActivationKey, resolveCanvasNodeActivation } from './canvasActivation';
import { toFlowNodes } from './canvasMapping';
import { WorkflowNodeBody } from './NodeCard';

describe('canvas node activation', () => {
  it('resolves the same selected branch, rail phase, and Drawer target for keyboard and pointer callers', () => {
    const [node] = toFlowNodes([{
      id: 'feature-node-b',
      entityType: 'feature',
      entityId: 'feature-b',
      label: '支付确认',
      status: 'ready',
      position: { x: 0, y: 0 },
      workflow: {
        phase: 'feature',
        phaseLabel: '功能点',
        detailTarget: { entityType: 'feature', entityId: 'feature-b' },
        review: { rounds: 0, latestRound: null, latestStatus: null },
        metrics: [],
        workers: [],
      },
    }]);

    expect(resolveCanvasNodeActivation(node, 'view')).toMatchObject({
      selectedNodeId: 'feature-node-b',
      railPhase: 'feature',
      drawerMode: 'view',
      drawerTarget: {
        entityType: 'feature',
        entityId: 'feature-b',
        featureId: 'feature-b',
        reviewStage: 'feature',
      },
    });
    expect(resolveCanvasNodeActivation(node, 'edit').drawerMode).toBe('edit');
    expect(isCanvasNodeActivationKey('Enter')).toBe(true);
    expect(isCanvasNodeActivationKey(' ')).toBe(true);
    expect(isCanvasNodeActivationKey('Escape')).toBe(false);
  });
});

describe('workflow node stage review truth', () => {
  it('renders a stale historical approval as invalid instead of current approved', () => {
    const dto: CanvasNodeDto = {
      id: 'verification:feature-a',
      entityType: 'verification_phase',
      entityId: 'feature-a',
      label: '结算功能点',
      status: 'passed',
      aggregatedStatus: 'green',
      position: { x: 0, y: 0 },
      workflow: {
        phase: 'verification',
        phaseLabel: '测试用例',
        detailTarget: { entityType: 'task', entityId: 'task-a', taskId: 'task-a' },
        review: {
          rounds: 2,
          latestRound: 2,
          latestStatus: 'approved',
          effectiveStatus: 'stale',
          isCurrent: false,
          invalidReason: { code: 'STAGE_REVIEW_STALE', message: '测试证据已变化' },
        },
        metrics: [{ key: 'testCases', label: '用例', value: 8 }],
        workers: [],
      },
    };
    const [node] = toFlowNodes([dto]);
    const markup = renderToStaticMarkup(<WorkflowNodeBody data={node.data} celebrating={false} />);

    expect(markup).toContain('data-review-validity="stale"');
    expect(markup).toContain('批准已失效');
    expect(markup).toContain('历史结论：已批准。测试证据已变化');
    expect(markup).not.toContain('>已通过</span>');
  });

  it('renders one combined requirement/design node and exposes the hidden design gate on development', () => {
    const approvedReview = {
      rounds: 1,
      latestRound: 1,
      latestStatus: 'approved',
      effectiveStatus: 'approved',
      isCurrent: true,
      invalidReason: null,
    };
    const planningDto: CanvasNodeDto = {
      id: 'requirement-a',
      entityType: 'requirement',
      entityId: 'requirement-a',
      label: '结算需求',
      status: 'designing',
      aggregatedStatus: 'yellow',
      position: { x: 0, y: 0 },
      workflow: {
        phase: 'requirement',
        phaseLabel: '需求与方案设计',
        detailTarget: { entityType: 'requirement', entityId: 'requirement-a' },
        review: approvedReview,
        metrics: [{ key: 'designApproval', label: '方案通过', value: 1, total: 2 }],
        workers: [],
        designGates: [
          {
            featureId: 'feature-a', featureSeq: 1, featureTitle: '结算入口', status: 'design_approved',
            review: approvedReview, designs: 1, contracts: 2,
          },
          {
            featureId: 'feature-b',
            featureSeq: 2,
            featureTitle: '支付确认',
            status: 'draft',
            review: { rounds: 0, latestRound: null, latestStatus: null },
            designs: 0,
            contracts: 0,
          },
        ],
      },
    };
    const [planning] = toFlowNodes([planningDto]);
    const planningMarkup = renderToStaticMarkup(
      <WorkflowNodeBody data={planning.data} celebrating={false} />,
    );
    expect(planningMarkup).toContain('需求与方案设计');
    expect(planningMarkup).toContain('方案 <span class="num">1/2</span>');
    expect(planningMarkup).toContain('>01</span>');

    const developmentDto: CanvasNodeDto = {
      ...planningDto,
      id: 'development-a',
      entityType: 'development_phase',
      entityId: 'feature-a',
      label: '结算功能点',
      status: 'draft',
      workflow: {
        phase: 'development',
        phaseLabel: '编码实现',
        detailTarget: { entityType: 'feature', entityId: 'feature-a' },
        review: { rounds: 0, latestRound: null, latestStatus: null },
        metrics: [],
        workers: [],
        designReview: approvedReview,
      },
    };
    const [development] = toFlowNodes([developmentDto]);
    const developmentMarkup = renderToStaticMarkup(
      <WorkflowNodeBody data={development.data} celebrating={false} />,
    );
    expect(developmentMarkup).toContain('前置方案 Gate');
    expect(developmentMarkup).toContain('>03</span>');
  });
});
