export interface LayoutWorkerNode {
  id: string;
  width: number;
  height: number;
}

export interface LayoutWorkerEdge {
  id: string;
  source: string;
  target: string;
  relationType: string;
}

export interface LayoutWorkerPayload {
  nodes: LayoutWorkerNode[];
  edges: LayoutWorkerEdge[];
}

const HIERARCHY_RELATIONS = new Set([
  'workflow_next',
  'requirement_has_feature',
  'feature_has_task',
  'requirement_has_task',
  'feature_has_design',
  'design_defines_contract',
  'task_has_changeset',
]);

export function isHierarchyRelation(relationType: string): boolean {
  return HIERARCHY_RELATIONS.has(relationType);
}

/** 共享给 Worker 与单测，保证测试覆盖实际进入 ELK 的边，而不只是序列化输入。 */
export function toHierarchyLayoutEdges(edges: LayoutWorkerEdge[]) {
  return edges
    .filter((edge) => isHierarchyRelation(edge.relationType))
    .map((edge) => ({ id: edge.id, sources: [edge.source], targets: [edge.target] }));
}

export interface LayoutWorkerRequest {
  requestId: number;
  payload: LayoutWorkerPayload;
}

export interface LayoutWorkerPosition {
  id: string;
  x: number;
  y: number;
}

export type LayoutWorkerResponse =
  | { requestId: number; ok: true; positions: LayoutWorkerPosition[] }
  | { requestId: number; ok: false; error: string };
