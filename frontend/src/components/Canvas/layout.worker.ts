import ELK, { type ElkNode } from 'elkjs/lib/elk.bundled.js';
import {
  toHierarchyLayoutEdges,
  type LayoutWorkerPayload,
  type LayoutWorkerPosition,
  type LayoutWorkerRequest,
  type LayoutWorkerResponse,
} from './layout.protocol';

interface LayoutWorkerScope {
  onmessage: ((event: MessageEvent<LayoutWorkerRequest>) => void) | null;
  postMessage(message: LayoutWorkerResponse): void;
}

const workerScope = self as unknown as LayoutWorkerScope;
const elk = new ELK();
let layoutQueue = Promise.resolve();

async function calculateLayout(payload: LayoutWorkerPayload): Promise<LayoutWorkerPosition[]> {
  const graph: ElkNode = {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'RIGHT',
      'elk.layered.spacing.nodeNodeBetweenLayers': '44',
      'elk.spacing.nodeNode': '24',
      'elk.layered.nodePlacement.strategy': 'SIMPLE',
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
      'elk.layered.crossingMinimization.forceNodeModelOrder': 'true',
      'elk.padding': '[top=24,left=24,bottom=24,right=24]',
    },
    children: payload.nodes,
    edges: toHierarchyLayoutEdges(payload.edges),
  };
  const result = await elk.layout(graph);
  return (result.children ?? []).map((child) => ({
    id: child.id,
    x: child.x ?? 0,
    y: child.y ?? 0,
  }));
}

workerScope.onmessage = (event) => {
  const { requestId, payload } = event.data;
  layoutQueue = layoutQueue.then(async () => {
    try {
      const positions = await calculateLayout(payload);
      workerScope.postMessage({ requestId, ok: true, positions });
    } catch {
      workerScope.postMessage({ requestId, ok: false, error: 'ELK 布局计算失败' });
    }
  });
};
