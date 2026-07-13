/**
 * 图谱自动分层布局（UI 设计系统 §5.2.1）：elkjs layered 算法，方向 RIGHT——
 * 分析 → 设计 → 拆分从左到右串行，随后按开发任务分支并行排列。
 * 只用"归属边"参与层次计算（依赖/冲突是注释性关系，参与布局会把层级拉乱）。
 * ELK 在专用 Web Worker 中执行，主线程只负责提取可结构化克隆的布局输入并应用坐标。
 */
import type { Edge } from '@xyflow/react';
import type { EntityFlowNode } from './canvasMapping';
import type {
  LayoutWorkerPayload,
  LayoutWorkerRequest,
  LayoutWorkerResponse,
} from './layout.protocol';

export interface LayoutResult {
  positions: Map<string, { x: number; y: number }>;
}

export interface LayoutWorkerPort {
  onmessage: ((event: MessageEvent<LayoutWorkerResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: LayoutWorkerRequest): void;
  terminate(): void;
}

type PendingLayout = {
  resolve: (positions: Array<{ id: string; x: number; y: number }>) => void;
  reject: (error: Error) => void;
};

function defaultWorkerFactory(): LayoutWorkerPort {
  return new Worker(new URL('./layout.worker.ts', import.meta.url), {
    type: 'module',
    name: 'canvas-layout',
  }) as unknown as LayoutWorkerPort;
}

export class LayoutWorkerClient {
  private worker: LayoutWorkerPort | null = null;
  private requestSequence = 0;
  private readonly pending = new Map<number, PendingLayout>();

  constructor(private readonly workerFactory: () => LayoutWorkerPort = defaultWorkerFactory) {}

  layout(payload: LayoutWorkerPayload): Promise<Array<{ id: string; x: number; y: number }>> {
    const requestId = ++this.requestSequence;
    return new Promise((resolve, reject) => {
      let worker: LayoutWorkerPort;
      try {
        worker = this.ensureWorker();
      } catch (error) {
        reject(error instanceof Error ? error : new Error('无法启动布局 Worker'));
        return;
      }
      this.pending.set(requestId, { resolve, reject });
      try {
        worker.postMessage({ requestId, payload });
      } catch (error) {
        this.pending.delete(requestId);
        reject(error instanceof Error ? error : new Error('无法向布局 Worker 发送请求'));
      }
    });
  }

  dispose(): void {
    this.failWorker(new Error('布局 Worker 已停止'));
  }

  private ensureWorker(): LayoutWorkerPort {
    if (this.worker) return this.worker;
    const worker = this.workerFactory();
    worker.onmessage = (event) => {
      const response = event.data;
      if (!response || !Number.isSafeInteger(response.requestId) || typeof response.ok !== 'boolean') {
        this.failWorker(new Error('布局 Worker 返回了无效响应'));
        return;
      }
      const pending = this.pending.get(response.requestId);
      if (!pending) return;
      this.pending.delete(response.requestId);
      if (response.ok) pending.resolve(response.positions);
      else pending.reject(new Error(response.error));
    };
    worker.onerror = (event) => {
      event.preventDefault();
      this.failWorker(new Error('布局 Worker 意外终止'));
    };
    this.worker = worker;
    return worker;
  }

  private failWorker(error: Error): void {
    const worker = this.worker;
    this.worker = null;
    if (worker) {
      worker.onmessage = null;
      worker.onerror = null;
      worker.terminate();
    }
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
  }
}

const sharedWorkerClient = new LayoutWorkerClient();

function dimension(value: number | null | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

export function toLayoutWorkerPayload(nodes: EntityFlowNode[], edges: Edge[]): LayoutWorkerPayload {
  return {
    nodes: nodes.map((node) => ({
      id: node.id,
      width: dimension(node.width, 216),
      height: dimension(node.height, 76),
    })),
    edges: edges.map((edge) => ({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      relationType: String((edge.data as { relationType?: string } | undefined)?.relationType ?? ''),
    })),
  };
}

export async function layoutGraph(nodes: EntityFlowNode[], edges: Edge[]): Promise<LayoutResult> {
  if (nodes.length === 0) return { positions: new Map() };
  const positions = await sharedWorkerClient.layout(toLayoutWorkerPayload(nodes, edges));
  return { positions: new Map(positions.map(({ id, x, y }) => [id, { x, y }])) };
}
