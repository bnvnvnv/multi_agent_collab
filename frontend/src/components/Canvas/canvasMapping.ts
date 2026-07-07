/**
 * 画布数据映射：后端 CanvasNodeDto/CanvasEdgeDto → React Flow 节点/边。
 * 含 13 类实体的图标/中文名映射与 edgeType → 连线样式规则。
 */
import { MarkerType, type Edge, type Node } from '@xyflow/react';
import type { CanvasEdgeDto, CanvasNodeDto } from '../../api/types';
import { STATUS_COLORS } from '../../utils/status';
import type { AvatarRole } from '../AgentAvatar/AgentAvatar';

/** 节点 data（type alias 以满足 React Flow 对 Record<string, unknown> 的约束） */
export type EntityNodeData = {
  entityType: string;
  entityId: string;
  label: string;
  status: string;
  aggregatedStatus?: string;
};

export type EntityFlowNode = Node<EntityNodeData, 'entityCard'>;

/** 13 类节点图标（03_NODE_VISUAL_SPEC §1 图标建议） */
const ENTITY_ICONS: Record<string, string> = {
  requirement: '🚩', repository: '📦', feature: '🧩', design_doc: '📄',
  design: '📄', designdoc: '📄', contract: '📜', task: '🧰',
  changeset: '🌿', change_set: '🌿', test_case: '📋', testcase: '📋',
  test_run: '🔍', testrun: '🔍', review: '☑️', issue: '⚠️',
  change_request: '⚡', changerequest: '⚡', decision: '💡',
};

/** 实体类型中文名 */
const ENTITY_LABELS: Record<string, string> = {
  requirement: '需求', repository: '仓库', feature: '功能点', design_doc: '设计',
  design: '设计', designdoc: '设计', contract: '契约', task: '任务',
  changeset: '变更集', change_set: '变更集', test_case: '测试用例', testcase: '测试用例',
  test_run: '测试执行', testrun: '测试执行', review: '评审', issue: '问题',
  change_request: '变更请求', changerequest: '变更请求', decision: '决策',
};

export function entityIcon(entityType: string): string {
  return ENTITY_ICONS[(entityType ?? '').toLowerCase()] ?? '📌';
}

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

/** 后端节点 → React Flow 节点 */
export function toFlowNodes(nodes: CanvasNodeDto[]): EntityFlowNode[] {
  return nodes.map((n) => ({
    id: n.id,
    type: 'entityCard' as const,
    position: { x: n.position?.x ?? 0, y: n.position?.y ?? 0 },
    data: {
      entityType: n.entityType,
      entityId: n.entityId,
      label: n.label,
      status: n.status,
      aggregatedStatus: n.aggregatedStatus,
    },
  }));
}

/**
 * relationType → 连线样式（02_CANVAS_INTERACTION_SPEC §5）：
 * 冲突=橙虚线；依赖=灰虚线；阻塞/失败=红；跨需求=紫；历史/废弃=浅灰；归属=默认实线。
 */
function edgeVisual(edgeType: string): { stroke: string; dash?: string } {
  const t = edgeType.toLowerCase();
  if (t.includes('conflict')) return { stroke: STATUS_COLORS.orange, dash: '6 4' };
  if (t.includes('depend')) return { stroke: STATUS_COLORS.gray, dash: '4 4' };
  if (t.includes('block') || t.includes('fail')) return { stroke: STATUS_COLORS.red };
  if (t.includes('cross') || t.includes('share')) return { stroke: STATUS_COLORS.purple };
  if (t.includes('history') || t.includes('deprecated')) return { stroke: '#D5DAE1' };
  return { stroke: '#C2C8D0' }; // 归属关系：默认灰实线
}

/** 后端边 → React Flow 边（默认贝塞尔曲线 + 箭头）。字段名以后端返回为准（R2 P0-4）。 */
export function toFlowEdges(edges: CanvasEdgeDto[]): Edge[] {
  return edges.map((e) => {
    const v = edgeVisual(e.relationType ?? '');
    return {
      id: e.id,
      source: e.sourceNodeId,
      target: e.targetNodeId,
      type: 'default', // 贝塞尔
      style: { stroke: v.stroke, strokeWidth: 1.6, strokeDasharray: v.dash },
      markerEnd: { type: MarkerType.ArrowClosed, color: v.stroke, width: 16, height: 16 },
    };
  });
}
