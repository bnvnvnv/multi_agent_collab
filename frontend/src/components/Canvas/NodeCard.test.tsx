import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { CanvasNodeDto, CanvasWorkflowPhase } from '../../api/types';
import { isCanvasNodeActivationKey, resolveCanvasNodeActivation } from './canvasActivation';
import { toFlowNodes } from './canvasMapping';
import { WorkflowNodeBody, workflowStatusLabel } from './NodeCard';

function workflowDto(
  phase: CanvasWorkflowPhase,
  entityType: string,
  status: string,
  overrides: Partial<CanvasNodeDto> = {},
): CanvasNodeDto {
  const requirementPhase = phase === 'analysis' || phase === 'design' || phase === 'split';
  const entityId = requirementPhase ? 'requirement-a' : 'task-a';
  return {
    id: `${phase}:${entityId}`,
    entityType,
    entityId,
    label: requirementPhase ? '结算需求' : '结算开发任务',
    status,
    seq: requirementPhase ? 4 : 7,
    position: { x: 0, y: 0 },
    workflow: {
      phase,
      phaseLabel: {
        analysis: '需求分析', design: '需求设计', split: '任务拆分',
        development: '代码编写', verification: '测试', acceptance: '验收',
      }[phase],
      detailTarget: requirementPhase
        ? { entityType: 'requirement', entityId }
        : { entityType: 'task', entityId, taskId: entityId },
      review: { rounds: 0, latestRound: null, latestStatus: null },
      metrics: [],
      workers: [],
    },
    ...overrides,
  };
}

describe('canvas node activation', () => {
  it('resolves pointer and keyboard activation to the real Task returned by the server', () => {
    const [node] = toFlowNodes([workflowDto('development', 'task', 'ready')]);

    expect(resolveCanvasNodeActivation(node, 'view')).toMatchObject({
      selectedNodeId: 'development:task-a',
      railPhase: 'development',
      drawerMode: 'view',
      drawerTarget: {
        entityType: 'task',
        entityId: 'task-a',
        taskId: 'task-a',
      },
    });
    expect(resolveCanvasNodeActivation(node, 'edit').drawerMode).toBe('edit');
    expect(isCanvasNodeActivationKey('Enter')).toBe(true);
    expect(isCanvasNodeActivationKey(' ')).toBe(true);
    expect(isCanvasNodeActivationKey('Escape')).toBe(false);
  });
});

describe('six-stage workflow node presentation', () => {
  it('renders a stale historical approval as invalid instead of current approved', () => {
    const dto = workflowDto('verification', 'verification_phase', 'passed', {
      aggregatedStatus: 'green',
      workflow: {
        phase: 'verification',
        phaseLabel: '测试',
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
    });
    const [node] = toFlowNodes([dto]);
    const markup = renderToStaticMarkup(<WorkflowNodeBody data={node.data} celebrating={false} />);

    expect(markup).toContain('data-review-validity="stale"');
    expect(markup).toContain('批准已失效');
    expect(markup).toContain('>待领取</span>');
    expect(markup).toContain('历史结论：已批准。测试证据已变化');
    expect(markup).not.toContain('>审核通过</span>');
  });

  it.each([
    ['analysis', 'requirement_analysis_phase', 'ready', '01', 'analyst', '待领取'],
    ['design', 'requirement_design_phase', 'in_progress', '02', 'design', '执行：进行中'],
    ['split', 'task_split_phase', 'changes_requested', '03', 'analyst', '审核不通过'],
    ['development', 'task', 'pending_review', '04', 'dev', '待审核'],
    ['verification', 'verification_phase', 'testing', '05', 'test', '执行：测试中'],
    ['acceptance', 'acceptance_phase', 'approved', '06', 'review', '待领取'],
  ] as const)(
    'renders %s as step %s with the expected role and lifecycle wording',
    (phase, entityType, status, step, role, wording) => {
      const [node] = toFlowNodes([workflowDto(phase, entityType, status)]);
      const markup = renderToStaticMarkup(<WorkflowNodeBody data={node.data} celebrating={false} />);

      expect(markup).toContain(`>${step}</span>`);
      expect(markup).toContain(`data-worker-role="${role}"`);
      expect(markup).toContain(wording);
      if (status === 'in_progress' || status === 'testing') {
        expect(markup).toContain('>待领取</span>');
      }
    },
  );

  it('shows approval only for a current effective approval', () => {
    const dto = workflowDto('acceptance', 'acceptance_phase', 'done', {
      workflow: {
        phase: 'acceptance',
        phaseLabel: '验收',
        detailTarget: { entityType: 'task', entityId: 'task-a', taskId: 'task-a' },
        review: {
          rounds: 1,
          latestRound: 1,
          latestStatus: 'approved',
          effectiveStatus: 'approved',
          isCurrent: true,
        },
        metrics: [],
        workers: [],
      },
    });
    const [node] = toFlowNodes([dto]);
    const markup = renderToStaticMarkup(<WorkflowNodeBody data={node.data} celebrating={false} />);

    expect(markup).toContain('>审核通过</span>');
  });

  it('renders the real Requirement or Task short reference for every workflow phase', () => {
    const [analysis] = toFlowNodes([workflowDto('analysis', 'requirement_analysis_phase', 'ready')]);
    const [verification] = toFlowNodes([workflowDto('verification', 'verification_phase', 'ready')]);

    const analysisMarkup = renderToStaticMarkup(
      <WorkflowNodeBody data={analysis.data} celebrating={false} />,
    );
    const verificationMarkup = renderToStaticMarkup(
      <WorkflowNodeBody data={verification.data} celebrating={false} />,
    );

    expect(analysisMarkup).toContain('REQ-4');
    expect(verificationMarkup).toContain('TASK-7');
  });

  it('renders three full workstations plus an accessible overflow count for additional workers', () => {
    const workers = Array.from({ length: 5 }, (_, index) => ({
      agentId: `agent-${index + 1}`,
      name: `Agent ${index + 1}`,
      role: 'dev' as const,
      state: 'busy' as const,
    }));
    const [development] = toFlowNodes([workflowDto('development', 'task', 'ready', {
      workflow: {
        ...workflowDto('development', 'task', 'ready').workflow!,
        workers,
      },
    })]);

    const markup = renderToStaticMarkup(
      <WorkflowNodeBody data={development.data} celebrating={false} />,
    );

    expect(markup.match(/data-worker-state="busy"/g)).toHaveLength(3);
    expect(markup).toContain('data-worker-total="5"');
    expect(markup).toContain('另有 2 个 Agent 工位');
    expect(markup).toContain('+2');
    expect(markup).toContain('执行：5 位 Agent');
    expect(markup).toContain('data-tone="yellow"');
  });

  it('uses the four product-facing review labels without changing canonical statuses', () => {
    expect(workflowStatusLabel('ready')).toBe('待领取');
    expect(workflowStatusLabel('pending_review')).toBe('待审核');
    expect(workflowStatusLabel('approved')).toBe('审核通过');
    expect(workflowStatusLabel('changes_requested')).toBe('审核不通过');
  });
});
