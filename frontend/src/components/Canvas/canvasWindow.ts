import type {
  CanvasData,
  CanvasEdgeDto,
  CanvasNodeDto,
  WorkflowReviewStage,
} from '../../api/types';

export const DEFAULT_CANVAS_NODE_LIMIT = 300;
export const MAX_CANVAS_NODE_LIMIT = 2_000;

const ENTITY_TYPE_ALIASES: Record<string, string> = {
  design: 'design_doc',
  designdoc: 'design_doc',
  change_set: 'changeset',
  testcase: 'test_case',
  testrun: 'test_run',
  changerequest: 'change_request',
};

export function canonicalCanvasEntityType(entityType: string): string {
  const normalized = entityType.trim().toLowerCase();
  return ENTITY_TYPE_ALIASES[normalized] ?? normalized;
}

export interface CanvasProjectionFocusTarget {
  entityType: string;
  entityId: string;
}

/** Map fact entities used by drawers/search to their concrete six-stage canvas projections. */
export function canvasProjectionFocusTarget(
  entityType: string,
  entityId: string,
  workflowStage?: WorkflowReviewStage,
): CanvasProjectionFocusTarget {
  const type = canonicalCanvasEntityType(entityType);
  if (type === 'requirement') {
    const projectedType = workflowStage === 'design'
      ? 'requirement_design_phase'
      : workflowStage === 'split'
        ? 'task_split_phase'
        : 'requirement_analysis_phase';
    return { entityType: projectedType, entityId };
  }
  if (type === 'task') {
    const projectedType = workflowStage === 'verification'
      ? 'verification_phase'
      : workflowStage === 'acceptance'
        ? 'acceptance_phase'
        : 'task';
    return { entityType: projectedType, entityId };
  }
  return { entityType: type, entityId };
}

/**
 * Treat every canvas response as an authoritative bounded window. The API already returns a
 * prefix rather than cursor pages, so replacing the window avoids stale client-side merges.
 * Defensive identity de-duplication keeps malformed responses from producing overlapping cards.
 */
export function normalizeCanvasWindow(data: CanvasData): CanvasData {
  const nodeIds = new Set<string>();
  const entityRefs = new Set<string>();
  const nodes: CanvasNodeDto[] = [];
  for (const node of data.nodes) {
    const ref = `${canonicalCanvasEntityType(node.entityType)}:${node.entityId}`;
    if (nodeIds.has(node.id) || entityRefs.has(ref)) continue;
    nodeIds.add(node.id);
    entityRefs.add(ref);
    nodes.push(node);
  }

  const edgeIds = new Set<string>();
  const edgeRefs = new Set<string>();
  const edges: CanvasEdgeDto[] = [];
  for (const edge of data.edges) {
    if (!nodeIds.has(edge.sourceNodeId) || !nodeIds.has(edge.targetNodeId)) continue;
    const ref = `${edge.sourceNodeId}:${edge.targetNodeId}:${edge.relationType ?? ''}`;
    if (edgeIds.has(edge.id) || edgeRefs.has(ref)) continue;
    edgeIds.add(edge.id);
    edgeRefs.add(ref);
    edges.push(edge);
  }

  return {
    ...data,
    pageInfo: {
      ...data.pageInfo,
      returned: nodes.length,
      hasMore: data.pageInfo.hasMore || data.pageInfo.total > nodes.length,
    },
    nodes,
    edges,
  };
}

export function nextCanvasNodeLimit(data: CanvasData, currentLimit: number): number | null {
  if (!data.pageInfo.hasMore) return null;
  const suggested = data.pageInfo.nextLimit
    ?? Math.min(data.pageInfo.total, currentLimit * 2, MAX_CANVAS_NODE_LIMIT);
  if (suggested <= currentLimit) return null;
  return Math.min(suggested, MAX_CANVAS_NODE_LIMIT);
}

export interface CanvasFocusFrame {
  x: number;
  y: number;
  zoom: number;
}

export interface CanvasEntryViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface CanvasReadableFitViewOptions {
  minZoom: number;
  maxZoom: number;
  padding: number;
  duration: number;
}

/** Minimum scale at which workflow card copy, references and workstations remain legible. */
export function canvasReadableZoom(viewportWidth: number): number {
  if (viewportWidth <= 720) return 0.86;
  if (viewportWidth <= 1_100) return 0.74;
  return 0.8;
}

/** Keep the native Fit View action readable; the remainder stays reachable by panning. */
export function canvasReadableFitViewOptions(viewportWidth: number): CanvasReadableFitViewOptions {
  return {
    minZoom: canvasReadableZoom(viewportWidth),
    maxZoom: 1.1,
    padding: 0.1,
    duration: 400,
  };
}

/**
 * Keep the first workflow stage readable and leave the next stage visibly entering from the
 * right. The full six-stage topology remains pannable without forcing cards into a tiny fit.
 */
export function canvasEntryViewport(
  node: Pick<CanvasNodeDto, 'entityType' | 'position'>,
  viewport: { width: number; height: number },
  sizeOf: (entityType: string) => { width: number; height: number },
): CanvasEntryViewport {
  const compact = viewport.width <= 720;
  const zoom = canvasReadableZoom(viewport.width);
  const leftInset = compact ? 18 : 32;
  const toolbarClearance = compact ? 52 : 56;
  const availableHeight = Math.max(1, viewport.height - toolbarClearance);
  const rowCenterY = toolbarClearance + availableHeight * (compact ? 0.46 : 0.5);
  const size = sizeOf(node.entityType);
  return {
    x: leftInset - node.position.x * zoom,
    y: rowCenterY - (node.position.y + size.height / 2) * zoom,
    zoom,
  };
}

/** Frame the target and its nearest one-hop context from persisted server coordinates. */
export function canvasFocusFrame(
  data: Pick<CanvasData, 'nodes' | 'edges'>,
  focusNodeId: string,
  viewport: { width: number; height: number },
  sizeOf: (entityType: string) => { width: number; height: number },
): CanvasFocusFrame | null {
  const target = data.nodes.find((node) => node.id === focusNodeId);
  if (!target) return null;
  const neighborIds = new Set<string>();
  for (const edge of data.edges) {
    if (edge.sourceNodeId === focusNodeId) neighborIds.add(edge.targetNodeId);
    if (edge.targetNodeId === focusNodeId) neighborIds.add(edge.sourceNodeId);
  }
  const neighbors = data.nodes
    .filter((node) => neighborIds.has(node.id))
    .sort((left, right) => {
      const leftDistance = (left.position.x - target.position.x) ** 2
        + (left.position.y - target.position.y) ** 2;
      const rightDistance = (right.position.x - target.position.x) ** 2
        + (right.position.y - target.position.y) ** 2;
      return leftDistance - rightDistance || left.id.localeCompare(right.id);
    })
    .slice(0, 8);
  const framedNodes = [target, ...neighbors];

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (const node of framedNodes) {
    const size = sizeOf(node.entityType);
    minX = Math.min(minX, node.position.x);
    minY = Math.min(minY, node.position.y);
    maxX = Math.max(maxX, node.position.x + size.width);
    maxY = Math.max(maxY, node.position.y + size.height);
  }
  const boundsWidth = Math.max(1, maxX - minX);
  const boundsHeight = Math.max(1, maxY - minY);
  const padding = 48;
  const availableWidth = Math.max(1, viewport.width - padding * 2);
  const availableHeight = Math.max(1, viewport.height - padding * 2);
  const zoom = Math.max(0.15, Math.min(1, availableWidth / boundsWidth, availableHeight / boundsHeight));
  return { x: (minX + maxX) / 2, y: (minY + maxY) / 2, zoom };
}
