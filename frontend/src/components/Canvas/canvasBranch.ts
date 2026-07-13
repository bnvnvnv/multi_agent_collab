import type { CanvasData } from '../../api/types';

export interface CanvasBranchSelection {
  nodeIds: Set<string>;
  edgeIds: Set<string>;
}

const SHARED_REQUIREMENT_PHASES = new Set(['analysis', 'design', 'split']);

function adjacentOneHop(
  data: Pick<CanvasData, 'edges'>,
  selectedNodeId: string,
): CanvasBranchSelection {
  const nodeIds = new Set<string>([selectedNodeId]);
  const edgeIds = new Set<string>();
  for (const edge of data.edges) {
    if (edge.sourceNodeId !== selectedNodeId && edge.targetNodeId !== selectedNodeId) continue;
    edgeIds.add(edge.id);
    nodeIds.add(edge.sourceNodeId);
    nodeIds.add(edge.targetNodeId);
  }
  return { nodeIds, edgeIds };
}

/**
 * Select one task delivery branch without walking from the shared split node into sibling tasks.
 * Planning nodes represent the whole requirement and intentionally leave every branch visible.
 */
export function canvasBranchSelection(
  data: Pick<CanvasData, 'nodes' | 'edges'>,
  selectedNodeId: string | null,
): CanvasBranchSelection | null {
  if (!selectedNodeId) return null;
  const selected = data.nodes.find((node) => node.id === selectedNodeId);
  if (!selected) return null;
  if (selected.phase && SHARED_REQUIREMENT_PHASES.has(selected.phase)) return null;
  if (!selected.phase) return adjacentOneHop(data, selectedNodeId);

  const workflowEdges = data.edges.filter((edge) => edge.relationType === 'workflow_next');
  const outgoing = new Map<string, typeof workflowEdges>();
  const incoming = new Map<string, typeof workflowEdges>();
  for (const edge of workflowEdges) {
    outgoing.set(edge.sourceNodeId, [...(outgoing.get(edge.sourceNodeId) ?? []), edge]);
    incoming.set(edge.targetNodeId, [...(incoming.get(edge.targetNodeId) ?? []), edge]);
  }

  const nodeIds = new Set<string>([selectedNodeId]);
  const edgeIds = new Set<string>();
  const walk = (start: string, index: Map<string, typeof workflowEdges>, next: 'sourceNodeId' | 'targetNodeId') => {
    const queue = [start];
    const expanded = new Set<string>();
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (expanded.has(current)) continue;
      expanded.add(current);
      for (const edge of index.get(current) ?? []) {
        edgeIds.add(edge.id);
        const nextNodeId = edge[next];
        if (!nodeIds.has(nextNodeId)) nodeIds.add(nextNodeId);
        queue.push(nextNodeId);
      }
    }
  };

  // Separate directional walks are intentional: reaching split while walking backwards must not
  // fan out through its outgoing edges into every sibling task branch.
  walk(selectedNodeId, outgoing, 'targetNodeId');
  walk(selectedNodeId, incoming, 'sourceNodeId');

  // Keep annotations whose two endpoints are already on this branch, without expanding through them.
  for (const edge of data.edges) {
    if (nodeIds.has(edge.sourceNodeId) && nodeIds.has(edge.targetNodeId)) edgeIds.add(edge.id);
  }
  return { nodeIds, edgeIds };
}
