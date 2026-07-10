/**
 * 画布数据映射：后端 CanvasNodeDto/CanvasEdgeDto → React Flow 节点/边。
 * UI 重设计 §5.2：节点携带短编号/优先级/负责 Agent/关联 Issue/进度；
 * 边语义三档——归属实线 / 依赖灰虚线 / 冲突橙虚线加粗（⚡ 角标由 ConflictEdge 渲染）。
 */
import { MarkerType, type Edge, type Node } from '@xyflow/react';
import type { CanvasEdgeDto, CanvasNodeDto } from '../../api/types';
import type { AvatarRole } from '../AgentAvatar/AgentAvatar';

/** 节点 data（type alias 以满足 React Flow 对 Record<string, unknown> 的约束） */
export type EntityNodeData = {
  entityType: string;
  entityId: string;
  label: string;
  status: string;
  aggregatedStatus?: string;
  seq?: number | null;
  priority?: string | null;
  assignee?: { agentId: string; name: string } | null;
  issues?: Array<{ id: string; seq?: number | null; severity: string; status: string }>;
  progress?: { done: number; total: number };
  /** 红色脉冲名额（页面内最多 3 处，防"圣诞树"） */
  pulse?: boolean;
};

export type EntityFlowNode = Node<EntityNodeData, 'entityCard'>;

/** 实体类型中文名 */
const ENTITY_LABELS: Record<string, string> = {
  requirement: '需求', repository: '仓库', feature: '功能点', design_doc: '设计',
  design: '设计', designdoc: '设计', contract: '契约', task: '任务',
  changeset: '变更集', change_set: '变更集', test_case: '测试用例', testcase: '测试用例',
  test_run: '测试执行', testrun: '测试执行', review: '评审', issue: '问题',
  change_request: '变更请求', changerequest: '变更请求', decision: '决策',
};

export function entityLabel(entityType: string): string {
  return ENTITY_LABELS[(entityType ?? '').toLowerCase()] ?? entityType;
}

/** 实体类型 → 小人角色款式（测试类=test、评审类=review、其余=dev） */
export function avatarRoleFor(entityType: string): AvatarRole {
  const t = (entityType ?? '').toLowerCase();
  if (t.startsWith('test')) return 'test';
  if (t === 'review') return 'review';
  return 'dev';
}

/** 三级卡尺寸（elk 布局与 fitView 依赖真实节点尺寸） */
export function nodeSize(entityType: string): { width: number; height: number } {
  switch ((entityType ?? '').toLowerCase()) {
    case 'requirement': return { width: 280, height: 112 };
    case 'feature': return { width: 240, height: 88 };
    case 'task': return { width: 216, height: 76 };
    default: return { width: 216, height: 64 };
  }
}

/** 后端节点 → React Flow 节点 */
export function toFlowNodes(nodes: CanvasNodeDto[]): EntityFlowNode[] {
  return nodes.map((n) => ({
    id: n.id,
    type: 'entityCard' as const,
    position: { x: n.position?.x ?? 0, y: n.position?.y ?? 0 },
    ...nodeSize(n.entityType),
    data: {
      entityType: n.entityType,
      entityId: n.entityId,
      label: n.label,
      status: n.status,
      aggregatedStatus: n.aggregatedStatus,
      seq: n.seq ?? null,
      priority: n.priority ?? null,
      assignee: n.assignee ?? null,
      issues: n.issues ?? [],
      progress: n.progress,
    },
  }));
}

/**
 * relationType → 连线样式（UI 重设计 §5.2.3）：
 * 归属=1.5px 实线中性；依赖=1.5px 灰虚线；冲突=2px 橙虚线（ConflictEdge 带 ⚡ 角标）；
 * 阻塞/失败传导=2px 红实线；跨需求=紫。色值一律 var()（随主题）。
 */
function edgeVisual(edgeType: string): { stroke: string; width: number; dash?: string } {
  const t = edgeType.toLowerCase();
  if (t.includes('conflict')) return { stroke: 'var(--c-orange)', width: 2, dash: '6 4' };
  if (t.includes('depend')) return { stroke: 'var(--c-gray)', width: 1.5, dash: '4 4' };
  if (t.includes('block') || t.includes('fail')) return { stroke: 'var(--c-red)', width: 2 };
  if (t.includes('cross') || t.includes('share')) return { stroke: 'var(--c-purple)', width: 1.5 };
  if (t.includes('history') || t.includes('deprecated')) return { stroke: 'var(--edge-muted)', width: 1.5 };
  return { stroke: 'var(--edge-own)', width: 1.5 }; // 归属关系
}

/** 后端边 → React Flow 边。冲突边使用自定义 edge type（中点 ⚡ 角标可点开冲突详情）。 */
export function toFlowEdges(edges: CanvasEdgeDto[]): Edge[] {
  return edges.map((e) => {
    const relationType = e.relationType ?? '';
    const v = edgeVisual(relationType);
    const isConflict = relationType.toLowerCase().includes('conflict');
    return {
      id: e.id,
      source: e.sourceNodeId,
      target: e.targetNodeId,
      type: isConflict ? 'conflict' : 'default',
      style: { stroke: v.stroke, strokeWidth: v.width, strokeDasharray: v.dash },
      markerEnd: isConflict ? undefined : { type: MarkerType.ArrowClosed, color: v.stroke, width: 16, height: 16 },
      data: { relationType, label: e.label ?? null, conflictId: e.conflictId, severity: e.severity },
    };
  });
}
