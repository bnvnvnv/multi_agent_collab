import { describe, expect, it, vi } from 'vitest';
import type { Edge } from '@xyflow/react';
import type { EntityFlowNode } from './canvasMapping';
import {
  LayoutWorkerClient,
  type LayoutWorkerPort,
  layoutGraph,
  toLayoutWorkerPayload,
} from './layout';
import {
  toHierarchyLayoutEdges,
  type LayoutWorkerRequest,
  type LayoutWorkerResponse,
} from './layout.protocol';

const payload = {
  nodes: [{ id: 'node-a', width: 216, height: 76 }],
  edges: [],
};

class FakeLayoutWorker implements LayoutWorkerPort {
  onmessage: ((event: MessageEvent<LayoutWorkerResponse>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  readonly messages: LayoutWorkerRequest[] = [];
  terminate = vi.fn();

  postMessage(message: LayoutWorkerRequest): void {
    this.messages.push(structuredClone(message));
  }

  respond(response: LayoutWorkerResponse): void {
    this.onmessage?.({ data: response } as MessageEvent<LayoutWorkerResponse>);
  }

  crash(): void {
    this.onerror?.({ preventDefault: vi.fn() } as unknown as ErrorEvent);
  }
}

describe('canvas layout worker client', () => {
  it('keeps workflow_next as a hierarchy edge and excludes annotation edges', () => {
    expect(toHierarchyLayoutEdges([
      { id: 'workflow', source: 'feature', target: 'design', relationType: 'workflow_next' },
      { id: 'contract', source: 'design', target: 'contract', relationType: 'design_defines_contract' },
      { id: 'dependency', source: 'a', target: 'b', relationType: 'task_depends_on_task' },
      { id: 'conflict', source: 'a', target: 'b', relationType: 'feature_conflicts_with_feature' },
    ])).toEqual([
      { id: 'workflow', sources: ['feature'], targets: ['design'] },
      { id: 'contract', sources: ['design'], targets: ['contract'] },
    ]);
  });

  it('serializes only cloneable layout fields and normalizes invalid dimensions', () => {
    const nodes = [{
      id: 'node-a',
      width: Number.NaN,
      height: 0,
      position: { x: 99, y: 88 },
      data: { callback: () => undefined },
    }] as unknown as EntityFlowNode[];
    const edges = [{
      id: 'edge-a',
      source: 'node-a',
      target: 'node-b',
      data: { relationType: 'feature_has_task', ignored: () => undefined },
    }] as Edge[];

    expect(toLayoutWorkerPayload(nodes, edges)).toEqual({
      nodes: [{ id: 'node-a', width: 216, height: 76 }],
      edges: [{
        id: 'edge-a',
        source: 'node-a',
        target: 'node-b',
        relationType: 'feature_has_task',
      }],
    });
  });

  it('correlates concurrent responses even when the worker completes out of order', async () => {
    const worker = new FakeLayoutWorker();
    const client = new LayoutWorkerClient(() => worker);
    const first = client.layout(payload);
    const second = client.layout(payload);
    expect(worker.messages.map((message) => message.requestId)).toEqual([1, 2]);

    worker.respond({ requestId: 2, ok: true, positions: [{ id: 'node-a', x: 20, y: 2 }] });
    worker.respond({ requestId: 1, ok: true, positions: [{ id: 'node-a', x: 10, y: 1 }] });
    await expect(first).resolves.toEqual([{ id: 'node-a', x: 10, y: 1 }]);
    await expect(second).resolves.toEqual([{ id: 'node-a', x: 20, y: 2 }]);
  });

  it('rejects an individual layout error while keeping the worker reusable', async () => {
    const worker = new FakeLayoutWorker();
    const client = new LayoutWorkerClient(() => worker);
    const failed = client.layout(payload);
    worker.respond({ requestId: 1, ok: false, error: 'ELK 布局计算失败' });
    await expect(failed).rejects.toThrow('ELK 布局计算失败');
    expect(worker.terminate).not.toHaveBeenCalled();

    const recovered = client.layout(payload);
    worker.respond({ requestId: 2, ok: true, positions: [] });
    await expect(recovered).resolves.toEqual([]);
  });

  it('rejects every pending request after a crash and creates a fresh worker next time', async () => {
    const firstWorker = new FakeLayoutWorker();
    const secondWorker = new FakeLayoutWorker();
    const factory = vi.fn()
      .mockReturnValueOnce(firstWorker)
      .mockReturnValueOnce(secondWorker);
    const client = new LayoutWorkerClient(factory);
    const first = client.layout(payload);
    const second = client.layout(payload);
    const firstRejected = expect(first).rejects.toThrow('布局 Worker 意外终止');
    const secondRejected = expect(second).rejects.toThrow('布局 Worker 意外终止');
    firstWorker.crash();
    await Promise.all([firstRejected, secondRejected]);
    expect(firstWorker.terminate).toHaveBeenCalledOnce();

    const recovered = client.layout(payload);
    expect(factory).toHaveBeenCalledTimes(2);
    secondWorker.respond({ requestId: 3, ok: true, positions: [{ id: 'node-a', x: 1, y: 2 }] });
    await expect(recovered).resolves.toEqual([{ id: 'node-a', x: 1, y: 2 }]);
  });

  it('does not start a worker for an empty graph', async () => {
    await expect(layoutGraph([], [])).resolves.toEqual({ positions: new Map() });
  });
});
