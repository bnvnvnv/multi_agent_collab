import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { CanvasWorkflowPhase } from '../../api/types';
import type { EntityFlowNode } from './canvasMapping';
import WorkflowStageRail, {
  suggestedWorkflowPhase,
  summarizeWorkflowStages,
} from './WorkflowStageRail';

function workflowNode(
  phase: CanvasWorkflowPhase,
  status: string,
  aggregatedStatus: string,
  suffix = 'a',
): EntityFlowNode {
  return {
    id: `${phase}-${suffix}`,
    type: 'entityCard',
    position: { x: 0, y: 0 },
    data: {
      entityType: phase === 'design' ? 'design_phase' : phase,
      entityId: suffix,
      label: `${phase}-${suffix}`,
      phase,
      phaseLabel: phase,
      status,
      aggregatedStatus,
    },
  };
}

describe('WorkflowStageRail', () => {
  it('always exposes exactly six navigation controls without creating graph nodes', () => {
    const summaries = summarizeWorkflowStages([
      workflowNode('requirement', 'done', 'green'),
      workflowNode('feature', 'developing', 'yellow'),
    ]);
    const markup = renderToStaticMarkup(
      <WorkflowStageRail summaries={summaries} activePhase="feature" onSelect={() => undefined} />,
    );

    expect((markup.match(/data-testid="workflow-stage-(?:requirement|feature|design|development|verification|acceptance)"/g) ?? []))
      .toHaveLength(6);
    expect(markup).toContain('aria-label="研发六阶段导航"');
    expect(markup).toContain('data-testid="workflow-stage-acceptance"');
    expect(markup).toContain('disabled=""');
    expect(markup).not.toContain('react-flow__node');
  });

  it('uses the worst branch status and points to the first incomplete available stage', () => {
    const summaries = summarizeWorkflowStages([
      workflowNode('requirement', 'done', 'green'),
      workflowNode('feature', 'done', 'green'),
      workflowNode('design', 'done', 'green'),
      workflowNode('development', 'done', 'green', 'a'),
      workflowNode('development', 'ci_failed', 'red', 'b'),
      workflowNode('verification', 'draft', 'gray'),
    ]);

    const development = summaries.find((stage) => stage.phase === 'development');
    expect(development).toMatchObject({ count: 2, completed: 1, tone: 'red', statusText: '1/2 已完成' });
    expect(suggestedWorkflowPhase(summaries)).toBe('development');
  });

  it('selects acceptance when the complete chain is green', () => {
    const summaries = summarizeWorkflowStages(([
      'requirement', 'feature', 'design', 'development', 'verification', 'acceptance',
    ] as CanvasWorkflowPhase[]).map((phase) => workflowNode(phase, 'done', 'green')));

    expect(suggestedWorkflowPhase(summaries)).toBe('acceptance');
  });
});
