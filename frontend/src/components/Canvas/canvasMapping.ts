/**
 * 画布数据映射：后端 CanvasNodeDto/CanvasEdgeDto → React Flow 节点/边。
 * UI 设计系统 §5.2：节点携带短编号/优先级/负责 Agent/关联 Issue/进度；
 * 边语义三档——归属实线 / 依赖灰虚线 / 冲突橙虚线加粗（⚡ 角标由 ConflictEdge 渲染）。
 */
import { MarkerType, type Edge, type Node } from '@xyflow/react';
import type {
  CanvasDetailTarget,
  CanvasEdgeDto,
  CanvasNodeDto,
  CanvasReviewSummary,
  CanvasWorkflowData,
  CanvasWorkflowMetric,
  CanvasWorkflowPhase,
  CanvasWorkflowWorker,
} from '../../api/types';
import type { DrawerTarget } from '../../state/canvas';
import { workflowReviewStageForScope } from '../../utils/stageReview';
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
  issues?: Array<{ id: string; seq?: number | null; severity: string; status: string | null }>;
  progress?: { done: number; total: number };
  taskId?: string | null;
  workflow?: CanvasWorkflowData;
  phase?: CanvasWorkflowPhase;
  phaseLabel?: string;
  detailTarget?: CanvasDetailTarget;
  review?: CanvasReviewSummary;
  metrics?: CanvasWorkflowMetric[];
  workers?: CanvasWorkflowWorker[];
  context?: Record<string, unknown>;
  /** 当前选中开发任务的同分支节点，复用选中描边但不改变真实选中对象。 */
  branchRelated?: boolean;
  /** 红色脉冲名额（页面内最多 3 处，防"圣诞树"） */
  pulse?: boolean;
};

export type EntityFlowNode = Node<EntityNodeData, 'entityCard'>;

/** 实体类型中文名 */
const ENTITY_LABELS: Record<string, string> = {
  requirement: '需求', repository: '仓库', feature: '功能点', design_doc: '设计',
  design: '设计', designdoc: '设计', contract: '契约', task: '开发任务',
  changeset: '变更集', change_set: '变更集', test_case: '测试用例', testcase: '测试用例',
  test_run: '测试执行', testrun: '测试执行', review: '评审', issue: '问题',
  change_request: '变更请求', changerequest: '变更请求', decision: '决策',
  requirement_analysis_phase: '需求分析', requirement_design_phase: '需求设计',
  task_split_phase: '任务拆分', development_phase: '代码编写',
  verification_phase: '测试', acceptance_phase: '验收',
};

export function entityLabel(entityType: string): string {
  return ENTITY_LABELS[(entityType ?? '').toLowerCase()] ?? entityType;
}

/** 实体类型 → 小人角色款式（测试类=test、评审类=review、其余=dev） */
export function avatarRoleFor(entityType: string): AvatarRole {
  const t = (entityType ?? '').toLowerCase();
  if (t.startsWith('test') || t === 'verification_phase') return 'test';
  if (t === 'review' || t === 'acceptance_phase') return 'review';
  return 'dev';
}

/** 办公室阶段卡尺寸（elk 布局与 fitView 依赖真实节点尺寸）。 */
export function nodeSize(entityType: string): { width: number; height: number } {
  switch ((entityType ?? '').toLowerCase()) {
    case 'requirement':
    case 'requirement_analysis_phase':
    case 'requirement_design_phase':
    case 'task_split_phase':
    case 'acceptance_phase':
      return { width: 240, height: 272 };
    case 'task':
    case 'development_phase':
    case 'verification_phase':
      return { width: 304, height: 272 };
    case 'feature': return { width: 216, height: 76 };
    default: return { width: 216, height: 64 };
  }
}

/** Synthetic 阶段节点只是一层投影，交互必须落到它指向的事实实体。 */
export function detailTargetFor(data: EntityNodeData): CanvasDetailTarget {
  const target = data.detailTarget ?? data.workflow?.detailTarget;
  if (target?.entityType?.trim() && target.entityId?.trim()) {
    const taskId = target.taskId ?? (target.entityType.toLowerCase() === 'task' ? target.entityId : undefined);
    return {
      entityType: target.entityType,
      entityId: target.entityId,
      ...(taskId ? { taskId } : {}),
    };
  }
  const normalizedType = (data.entityType ?? '').toLowerCase();
  if (normalizedType === 'task' || data.taskId) {
    const taskId = data.taskId ?? data.entityId;
    return { entityType: 'task', entityId: taskId, taskId };
  }
  if (
    normalizedType === 'requirement_analysis_phase'
    || normalizedType === 'requirement_design_phase'
    || normalizedType === 'task_split_phase'
  ) {
    return { entityType: 'requirement', entityId: data.entityId };
  }
  return {
    entityType: data.entityType,
    entityId: data.entityId,
    ...(data.taskId ? { taskId: data.taskId } : {}),
  };
}

/** 鼠标与键盘共用同一 Drawer 上下文，避免阶段节点交互路径分叉。 */
export function drawerTargetFor(data: EntityNodeData): DrawerTarget {
  const target = detailTargetFor(data);
  const workflowStage = workflowReviewStageForScope(target.entityType, data.phase);
  const designArtifacts = target.entityType.toLowerCase() === 'requirement'
    ? data.workflow?.designGates
    : undefined;
  return {
    ...target,
    label: data.label,
    status: data.status,
    ...(workflowStage ? { workflowStage } : {}),
    ...(designArtifacts ? { designArtifacts } : {}),
  };
}

/** 后端节点 → React Flow 节点 */
export function toFlowNodes(nodes: CanvasNodeDto[]): EntityFlowNode[] {
  return nodes.map((n) => {
    const workflow = n.workflow;
    return {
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
        issues: n.issues ?? workflow?.issues ?? [],
        progress: n.progress,
        taskId: n.taskId ?? null,
        workflow,
        phase: n.phase ?? workflow?.phase,
        phaseLabel: n.phaseLabel ?? workflow?.phaseLabel,
        detailTarget: n.detailTarget ?? workflow?.detailTarget,
        review: n.review ?? workflow?.review,
        metrics: n.metrics ?? workflow?.metrics ?? [],
        workers: n.workers ?? workflow?.workers ?? [],
        context: n.context,
      },
    };
  });
}

/**
 * relationType → 连线样式（UI 设计系统 §5.2.3）：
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
