import { describe, expect, it } from 'vitest';
import type { CanvasData, CanvasNodeDto } from '../../api/types';
import { canvasBranchSelection } from './canvasBranch';

function node(id: string, phase: NonNullable<CanvasNodeDto['phase']>): CanvasNodeDto {
  return {
    id,
    entityType: phase === 'development' ? 'task' : `${phase}_phase`,
    entityId: id,
    label: id,
    status: 'ready',
    phase,
    position: { x: 0, y: 0 },
  };
}

function graph(): Pick<CanvasData, 'nodes' | 'edges'> {
  const nodes = [
    node('analysis', 'analysis'),
    node('design', 'design'),
    node('split', 'split'),
    node('task-a', 'development'),
    node('test-a', 'verification'),
    node('accept-a', 'acceptance'),
    node('task-b', 'development'),
    node('test-b', 'verification'),
    node('accept-b', 'acceptance'),
  ];
  const tuples = [
    ['analysis', 'design'], ['design', 'split'],
    ['split', 'task-a'], ['task-a', 'test-a'], ['test-a', 'accept-a'],
    ['split', 'task-b'], ['task-b', 'test-b'], ['test-b', 'accept-b'],
  ];
  return {
    nodes,
    edges: [
      ...tuples.map(([sourceNodeId, targetNodeId]) => ({
        id: `${sourceNodeId}->${targetNodeId}`,
        sourceNodeId,
        targetNodeId,
        relationType: 'workflow_next',
      })),
      {
        id: 'task-dependency',
        sourceNodeId: 'task-a',
        targetNodeId: 'task-b',
        relationType: 'task_depends_on_task',
      },
    ],
  };
}

describe('canvas task branch selection', () => {
  it('keeps the shared requirement chain and one task chain without following sibling or dependency edges', () => {
    const selected = canvasBranchSelection(graph(), 'test-a');

    expect([...selected!.nodeIds].sort()).toEqual([
      'accept-a', 'analysis', 'design', 'split', 'task-a', 'test-a',
    ]);
    expect(selected!.edgeIds.has('task-dependency')).toBe(false);
    expect(selected!.nodeIds.has('task-b')).toBe(false);
  });

  it.each(['analysis', 'design', 'split'])('leaves every task visible for shared %s planning phase', (id) => {
    expect(canvasBranchSelection(graph(), id)).toBeNull();
  });
});
