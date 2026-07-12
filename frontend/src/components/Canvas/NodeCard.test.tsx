import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { CanvasNodeDto } from '../../api/types';
import { toFlowNodes } from './canvasMapping';
import { WorkflowNodeBody } from './NodeCard';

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
});
