import { describe, expect, it } from 'vitest';
import type { CanvasData, CanvasNodeDto } from '../../api/types';
import {
  MAX_CANVAS_NODE_LIMIT,
  canvasEntryViewport,
  canvasFocusFrame,
  canvasProjectionFocusTarget,
  canvasReadableFitViewOptions,
  canvasReadableZoom,
  canonicalCanvasEntityType,
  nextCanvasNodeLimit,
  normalizeCanvasWindow,
} from './canvasWindow';

function node(id: string, entityType: string, entityId: string): CanvasNodeDto {
  return {
    id,
    entityType,
    entityId,
    label: id,
    status: 'draft',
    position: { x: 0, y: 0 },
  };
}

function canvas(overrides: Partial<CanvasData> = {}): CanvasData {
  return {
    canvasViewId: 'view-a',
    layoutType: 'layered',
    projectionRevision: 8,
    pageInfo: { total: 4, returned: 4, hasMore: false, nextLimit: null },
    nodes: [],
    edges: [],
    ...overrides,
  };
}

describe('bounded canvas window', () => {
  it('canonicalizes deep-link aliases before sending a focus query', () => {
    expect(canonicalCanvasEntityType('design')).toBe('design_doc');
    expect(canonicalCanvasEntityType('change_set')).toBe('changeset');
    expect(canonicalCanvasEntityType('TASK')).toBe('task');
  });

  it.each([
    ['requirement', undefined, 'requirement_analysis_phase'],
    ['requirement', 'analysis', 'requirement_analysis_phase'],
    ['requirement', 'design', 'requirement_design_phase'],
    ['requirement', 'split', 'task_split_phase'],
    ['task', undefined, 'task'],
    ['task', 'development', 'task'],
    ['task', 'verification', 'verification_phase'],
    ['task', 'acceptance', 'acceptance_phase'],
  ] as const)('maps %s stage %s to the exact six-stage focus projection', (type, stage, projectedType) => {
    expect(canvasProjectionFocusTarget(type, 'entity-a', stage)).toEqual({
      entityType: projectedType,
      entityId: 'entity-a',
    });
  });

  it('deduplicates nodes and edges while dropping edges outside the returned window', () => {
    const normalized = normalizeCanvasWindow(canvas({
      nodes: [
        node('node-a', 'design', 'entity-a'),
        node('node-a-duplicate-id', 'design_doc', 'entity-a'),
        node('node-b', 'task', 'entity-b'),
        node('node-b', 'issue', 'entity-c'),
      ],
      edges: [
        { id: 'edge-a', sourceNodeId: 'node-a', targetNodeId: 'node-b', relationType: 'owns' },
        { id: 'edge-b', sourceNodeId: 'node-a', targetNodeId: 'node-b', relationType: 'owns' },
        { id: 'edge-c', sourceNodeId: 'node-a', targetNodeId: 'missing', relationType: 'owns' },
      ],
    }));

    expect(normalized.nodes.map((item) => item.id)).toEqual(['node-a', 'node-b']);
    expect(normalized.edges.map((item) => item.id)).toEqual(['edge-a']);
    expect(normalized.pageInfo).toMatchObject({ total: 4, returned: 2, hasMore: true });
  });

  it('uses the server nextLimit and never exceeds the hard window limit', () => {
    expect(nextCanvasNodeLimit(canvas({
      pageInfo: { total: 900, returned: 300, hasMore: true, nextLimit: 600 },
    }), 300)).toBe(600);
    expect(nextCanvasNodeLimit(canvas({
      pageInfo: { total: 2_500, returned: 1_500, hasMore: true, nextLimit: null },
    }), 1_500)).toBe(MAX_CANVAS_NODE_LIMIT);
    expect(nextCanvasNodeLimit(canvas({
      pageInfo: { total: 2_500, returned: 2_000, hasMore: true, nextLimit: null },
    }), 2_000)).toBeNull();
    expect(nextCanvasNodeLimit(canvas({
      pageInfo: { total: 300, returned: 300, hasMore: false, nextLimit: null },
    }), 300)).toBeNull();
  });

  it('frames the focus target with nearest one-hop context from stable coordinates', () => {
    const data = canvas({
      nodes: [
        { ...node('target', 'design_doc', 'entity-a'), position: { x: 1_100, y: 100 } },
        { ...node('neighbor', 'feature', 'entity-b'), position: { x: 770, y: 100 } },
        { ...node('unrelated', 'requirement', 'entity-c'), position: { x: 100, y: 900 } },
      ],
      edges: [
        { id: 'edge-a', sourceNodeId: 'neighbor', targetNodeId: 'target', relationType: 'owns' },
      ],
    });
    const sizeOf = (type: string) => type === 'feature'
      ? { width: 240, height: 88 }
      : { width: 216, height: 64 };

    expect(canvasFocusFrame(data, 'target', { width: 580, height: 600 }, sizeOf)).toEqual({
      x: 1_043,
      y: 144,
      zoom: 484 / 546,
    });
    expect(canvasFocusFrame(data, 'unrelated', { width: 580, height: 600 }, sizeOf)).toEqual({
      x: 208,
      y: 932,
      zoom: 1,
    });
  });

  it('opens a workflow at readable scale with its first card aligned to the left', () => {
    const first = { ...node('first', 'requirement', 'requirement-a'), position: { x: 100, y: 80 } };
    const sizeOf = () => ({ width: 240, height: 272 });

    const desktop = canvasEntryViewport(first, { width: 1_020, height: 700 }, sizeOf);
    expect(desktop).toMatchObject({ x: -42, zoom: 0.74 });
    expect(desktop.y).toBeCloseTo(218.16);

    const mobile = canvasEntryViewport(first, { width: 390, height: 550 }, sizeOf);
    expect(mobile).toMatchObject({ x: -68, zoom: 0.86 });
    expect(mobile.y).toBeCloseTo(95.32);
  });

  it('keeps native Fit View above the responsive card-readability floor', () => {
    expect(canvasReadableZoom(390)).toBe(0.86);
    expect(canvasReadableZoom(1_020)).toBe(0.74);
    expect(canvasReadableZoom(1_280)).toBe(0.8);
    expect(canvasReadableFitViewOptions(390)).toEqual({
      minZoom: 0.86,
      maxZoom: 1.1,
      padding: 0.1,
      duration: 400,
    });
  });
});
