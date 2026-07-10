/**
 * 图谱自动分层布局（UI 重设计 §5.2.1）：elkjs layered 算法，方向 RIGHT——
 * 需求 → 功能点 → 任务从左到右分列，同父子树垂直聚簇。
 * 只用"归属边"参与层次计算（依赖/冲突是注释性关系，参与布局会把层级拉乱）。
 * elk.bundled 在主线程跑（<200 节点毫秒级；>200 节点按需求折叠是三批路线图内容）。
 */
import type { Edge } from '@xyflow/react';
import type { EntityFlowNode } from './canvasMapping';

/** elk.bundled ~1.4MB：动态加载（首次布局时才拉取），不进主包 */
type ElkInstance = { layout: (graph: object) => Promise<ElkLayoutResult> };
interface ElkLayoutResult { children?: Array<{ id: string; x?: number; y?: number }> }
let elkPromise: Promise<ElkInstance> | null = null;
function getElk(): Promise<ElkInstance> {
  elkPromise ??= import('elkjs/lib/elk.bundled.js').then(
    (m) => new (m.default as unknown as new () => ElkInstance)(),
  );
  return elkPromise;
}

/** 归属关系边（参与层次布局） */
const HIERARCHY_RELATIONS = new Set([
  'requirement_has_feature', 'feature_has_task', 'requirement_has_task',
  'feature_has_design', 'design_has_contract', 'task_has_changeset',
]);

export interface LayoutResult {
  positions: Map<string, { x: number; y: number }>;
}

export async function layoutGraph(nodes: EntityFlowNode[], edges: Edge[]): Promise<LayoutResult> {
  if (nodes.length === 0) return { positions: new Map() };
  const graph = {
    id: 'root',
    layoutOptions: {
      'elk.algorithm': 'layered',
      'elk.direction': 'RIGHT',
      'elk.layered.spacing.nodeNodeBetweenLayers': '96',
      'elk.spacing.nodeNode': '32',
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
      'elk.layered.crossingMinimization.forceNodeModelOrder': 'false',
      'elk.padding': '[top=24,left=24,bottom=24,right=24]',
    },
    children: nodes.map((n) => ({
      id: n.id,
      width: n.width ?? 216,
      height: n.height ?? 76,
    })),
    edges: edges
      .filter((e) => {
        const rel = String((e.data as { relationType?: string } | undefined)?.relationType ?? '');
        return HIERARCHY_RELATIONS.has(rel);
      })
      .map((e) => ({ id: e.id, sources: [e.source], targets: [e.target] })),
  };
  const res = await (await getElk()).layout(graph);
  const positions = new Map<string, { x: number; y: number }>();
  for (const child of res.children ?? []) {
    positions.set(child.id, { x: child.x ?? 0, y: child.y ?? 0 });
  }
  return { positions };
}
