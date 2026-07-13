/**
 * 图谱画布（UI 设计系统 §5.2）：
 * - elkjs layered 手动布局：工具栏"重新布局"一键回排并落库（300ms 过渡）；
 * - 三级节点卡 + 边语义（归属实线/依赖灰虚线/冲突橙虚线⚡角标/失败红）；
 * - 失败红脉冲全画布限 3 处（防圣诞树）；选中节点=聚焦模式（无关节点降透明 0.25）；
 * - fitView maxZoom 1.1（杜绝"米粒图"）；MiniMap 左下与图例错位；
 * - 状态过滤 chips（与驾驶舱健康度章同一套档位）；空态引导（idle 小人 + 双动作）；
 * - 拖拽结束 PATCH 保存位置；单击抽屉、双击编辑；搜索定位 2s 高亮。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  MiniMap,
  ReactFlow,
  getBezierPath,
  useEdgesState,
  useNodesState,
  type Edge,
  type EdgeProps,
  type EdgeTypes,
  type NodeMouseHandler,
  type NodeTypes,
  type ReactFlowInstance,
} from '@xyflow/react';
import { Building2, LayoutGrid, Plus, Zap } from 'lucide-react';
import * as api from '../../api/client';
import { navigate } from '../../hooks/useHashRoute';
import { useCanvasStore, type CanvasFilter } from '../../state/canvas';
import { useThemeStore } from '../../state/theme';
import { toast, toastApiError } from '../../state/ui';
import { resolveToneColor, statusTone } from '../../utils/status';
import AgentAvatar from '../AgentAvatar/AgentAvatar';
import NodeCard from './NodeCard';
import {
  CanvasNodeActivationContext,
  resolveCanvasNodeActivation,
  type CanvasNodeActivationHandler,
} from './canvasActivation';
import {
  DEFAULT_CANVAS_NODE_LIMIT,
  canvasEntryViewport,
  canvasFocusFrame,
  canonicalCanvasEntityType,
  nextCanvasNodeLimit,
  normalizeCanvasWindow,
} from './canvasWindow';
import { layoutGraph } from './layout';
import OfficeBackdrop from './OfficeBackdrop';
import WorkflowStageRail, {
  suggestedWorkflowPhase,
  summarizeWorkflowStages,
} from './WorkflowStageRail';
import {
  nodeSize,
  toFlowEdges,
  toFlowNodes,
  type EntityFlowNode,
  type EntityNodeData,
} from './canvasMapping';

/** nodeTypes / edgeTypes 必须模块级常量，避免 React Flow 每次渲染重建 */
const nodeTypes: NodeTypes = { entityCard: NodeCard };

/** 冲突边：橙虚线 + 中点 ⚡ 角标（点击进治理页协调） */
function ConflictEdge({ id, sourceX, sourceY, targetX, targetY, style, data }: EdgeProps) {
  const [path, labelX, labelY] = getBezierPath({ sourceX, sourceY, targetX, targetY });
  return (
    <>
      <BaseEdge id={id} path={path} style={style} />
      <EdgeLabelRenderer>
        <span
          className="edge-badge"
          style={{ position: 'absolute', transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)` }}
          title={`冲突：${String((data as { label?: string } | undefined)?.label ?? '')}（点击去治理页协调）`}
          onClick={() => navigate('/governance')}
        >
          <Zap /> 冲突
        </span>
      </EdgeLabelRenderer>
    </>
  );
}
const edgeTypes: EdgeTypes = { conflict: ConflictEdge };

/** 评审中类状态（过滤 chips 的"待评审"档） */
const REVIEW_STATUSES = new Set(['submitted_for_review', 'reviewing', 'design_reviewing', 'code_reviewing']);

/** 节点是否匹配当前过滤档位 */
function matchesFilter(data: EntityNodeData, filter: CanvasFilter): boolean {
  if (filter === 'all') return true;
  const s = (data.status ?? '').toLowerCase();
  if (filter === 'red') return statusTone(s) === 'red' || (data.aggregatedStatus ?? '').toLowerCase() === 'red';
  if (filter === 'review') return REVIEW_STATUSES.has(s);
  if (filter === 'ready') return s === 'ready';
  // active：进行中（黄色调，且不属于待评审档）
  return statusTone(s) === 'yellow' && !REVIEW_STATUSES.has(s);
}

const FILTER_CHIPS: Array<{ value: CanvasFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'active', label: '进行中' },
  { value: 'ready', label: '待领取' },
  { value: 'review', label: '待评审' },
  { value: 'red', label: '失败' },
];

/** 失败态（红脉冲名额判定） */
const FAIL_STATUSES = new Set(['test_failed', 'review_failed', 'problem', 'failed', 'ci_failed']);

/** 连线颜色图例（右下角，可折叠） */
function EdgeLegend() {
  // 默认收起：展开态会遮住右下方节点
  const [collapsed, setCollapsed] = useState(true);
  const items: Array<{ label: string; color: string; dash?: boolean }> = [
    { label: '归属关系', color: 'var(--edge-own)' },
    { label: '依赖', color: 'var(--c-gray)', dash: true },
    { label: '冲突', color: 'var(--c-orange)', dash: true },
    { label: '阻塞 / 失败', color: 'var(--c-red)' },
    { label: '跨需求引用', color: 'var(--c-purple)' },
  ];
  return (
    <div className="canvas-legend">
      <button className="canvas-legend__toggle" onClick={() => setCollapsed((v) => !v)}>
        {collapsed ? '图例 ▸' : '图例 ▾'}
      </button>
      {!collapsed && (
        <ul className="canvas-legend__list">
          {items.map((it) => (
            <li key={it.label} className="canvas-legend__item">
              <span
                className="canvas-legend__line"
                style={{
                  background: it.dash
                    ? `repeating-linear-gradient(90deg, ${it.color} 0 6px, transparent 6px 10px)`
                    : it.color,
                }}
                aria-hidden="true"
              />
              {it.label}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Agent 拆分指令模板（空态"复制拆分指令"，冷启动引导） */
const SPLIT_PROMPT = `请阅读本项目的协作平台技能文档（skill/），使用平台 API 完成：
1. 领取需求并拆分为功能点与 Agent 开发工作项（每个工作项给出目标/边界/完成标准）；
2. 拆分完成后提交需求评审。项目与鉴权信息见环境变量。`;

export interface CanvasWorkspaceProps {
  projectId: string;
  requirementId?: string;
}

interface CanvasFocusTarget {
  entityType: string;
  entityId: string;
  requestTs: number;
}

export default function CanvasWorkspace({ projectId, requirementId }: CanvasWorkspaceProps) {
  const openDrawer = useCanvasStore((s) => s.openDrawer);
  const statusFilter = useCanvasStore((s) => s.statusFilter);
  const setStatusFilter = useCanvasStore((s) => s.setStatusFilter);
  const focusRequest = useCanvasStore((s) => s.focusRequest);
  const clearFocusRequest = useCanvasStore((s) => s.clearFocusRequest);
  const theme = useThemeStore((s) => s.resolved);
  const [nodeLimit, setNodeLimit] = useState(DEFAULT_CANVAS_NODE_LIMIT);
  const [focusTarget, setFocusTarget] = useState<CanvasFocusTarget | null>(null);
  const { data, isLoading, isFetching, isError, error, refetch } = useQuery({
    queryKey: [
      'canvas',
      projectId,
      requirementId ?? null,
      nodeLimit,
      focusTarget?.entityType ?? null,
      focusTarget?.entityId ?? null,
    ],
    queryFn: ({ signal }) => api.getCanvas(projectId, requirementId, {
      nodeLimit,
      focus: focusTarget ?? undefined,
      signal,
    }),
    placeholderData: (previous) => previous,
    select: normalizeCanvasWindow,
  });

  const [nodes, setNodes, onNodesChange] = useNodesState<EntityFlowNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  /** 搜索定位后 2s 高亮的节点 id */
  const [highlightId, setHighlightId] = useState<string | null>(null);
  /** 选中节点（聚焦模式：无关节点降透明度） */
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  /** 五阶段轨道只控制定位，不进入画布事实节点或业务选中态。 */
  const [railPhase, setRailPhase] = useState<EntityNodeData['phase'] | null>(null);
  /** 重新布局的 300ms 位移过渡开关 */
  const [animating, setAnimating] = useState(false);
  const [flowInstance, setFlowInstance] = useState<ReactFlowInstance<EntityFlowNode, Edge> | null>(null);
  const flowRef = useRef<ReactFlowInstance<EntityFlowNode, Edge> | null>(null);
  const canvasWrapRef = useRef<HTMLDivElement | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const pendingPositionsRef = useRef(new Map<string, { x: number; y: number }>());
  const initialFitDoneRef = useRef<string | null>(null);

  // 一次性全局请求转为本视图的稳定查询参数。清空全局请求后，后续实时重取仍会保留目标节点。
  useEffect(() => {
    if (!focusRequest) return;
    setFocusTarget({
      entityType: canonicalCanvasEntityType(focusRequest.entityType),
      entityId: focusRequest.entityId,
      requestTs: focusRequest.ts,
    });
  }, [focusRequest]);

  useEffect(() => () => {
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
  }, []);

  /** 与选中节点同属一个功能点泳道的节点/边集合（聚焦模式）。
      注意基于服务端 data.edges 计算而非 edges state——后者由下方 effect 重建，
      依赖它会形成 setEdges → related 变化 → effect → setEdges 的无限循环 */
  const related = useMemo(() => {
    if (!selectedNodeId || !data) return null;
    const selected = data.nodes.find((node) => node.id === selectedNodeId);
    // 根节点代表整个需求规划，选中时保留全部功能点分支。
    if (selected?.phase === 'requirement') return null;
    if (selected?.phase && selected.entityId) {
      const nodeById = new Map(data.nodes.map((node) => [node.id, node]));
      const nodeIds = new Set(
        data.nodes
          .filter((node) => node.phase !== 'requirement' && node.entityId === selected.entityId)
          .map((node) => node.id),
      );
      const edgeIds = new Set<string>();
      for (const edge of data.edges) {
        if (nodeIds.has(edge.sourceNodeId) && nodeIds.has(edge.targetNodeId)) {
          edgeIds.add(edge.id);
          continue;
        }
        const source = nodeById.get(edge.sourceNodeId);
        const target = nodeById.get(edge.targetNodeId);
        if (
          source?.phase === 'requirement'
          && target?.phase === 'feature'
          && target.entityId === selected.entityId
        ) {
          nodeIds.add(source.id);
          edgeIds.add(edge.id);
        }
      }
      return { nodeIds, edgeIds };
    }
    const nodeIds = new Set<string>([selectedNodeId]);
    const edgeIds = new Set<string>();
    for (const e of data.edges) {
      if (e.sourceNodeId === selectedNodeId || e.targetNodeId === selectedNodeId) {
        edgeIds.add(e.id);
        nodeIds.add(e.sourceNodeId);
        nodeIds.add(e.targetNodeId);
      }
    }
    return { nodeIds, edgeIds };
  }, [selectedNodeId, data]);

  const focusedCanvasNode = useMemo(() => {
    if (!focusTarget || !data) return null;
    return data.nodes.find(
      (node) => canonicalCanvasEntityType(node.entityType) === focusTarget.entityType
        && node.entityId === focusTarget.entityId,
    ) ?? null;
  }, [focusTarget, data]);

  const workflowStageSummaries = useMemo(() => summarizeWorkflowStages(nodes), [nodes]);
  const activeRailPhase = railPhase ?? suggestedWorkflowPhase(workflowStageSummaries);

  // 服务端数据到达/变化时重建节点与边；过滤/高亮/聚焦/脉冲通过 className 与 data 施加
  useEffect(() => {
    if (!data) return;
    const flowNodes = toFlowNodes(data.nodes);
    // 红脉冲名额：失败任务优先，全画布最多 3 处
    const pulseIds = new Set(
      flowNodes
        .filter((n) => FAIL_STATUSES.has((n.data.status ?? '').toLowerCase()))
        .sort((a, b) => Number(b.data.entityType === 'task') - Number(a.data.entityType === 'task'))
        .slice(0, 3)
        .map((n) => n.id),
    );
    setNodes(
      flowNodes.map((n) => {
        const pendingPosition = pendingPositionsRef.current.get(n.id);
        return {
          ...n,
          position: pendingPosition ?? n.position,
          selected: n.id === selectedNodeId,
          data: {
            ...n.data,
            pulse: pulseIds.has(n.id),
            branchRelated: Boolean(related?.nodeIds.has(n.id) && n.id !== selectedNodeId),
          },
          className: [
            matchesFilter(n.data, statusFilter) ? '' : 'is-filtered-out',
            n.id === highlightId ? 'is-search-hit' : '',
          ].join(' ').trim() || undefined,
        };
      }),
    );
    setEdges(
      toFlowEdges(data.edges).map((e) => ({
        ...e,
        className: related && !related.edgeIds.has(e.id) ? 'is-dimmed' : undefined,
      })),
    );
  }, [data, statusFilter, highlightId, selectedNodeId, related, setNodes, setEdges]);

  // React Flow mounts before the async graph arrives, so framing is explicit instead of using
  // its one-shot fitView prop. Loading more never re-frames an already active viewport.
  useEffect(() => {
    if (!data || !flowInstance || focusRequest || focusTarget || data.nodes.length === 0) return;
    if (nodes.length !== data.nodes.length || initialFitDoneRef.current === data.canvasViewId) return;
    const firstStage = nodes.find((node) => node.data.phase === 'requirement') ?? nodes[0];
    const viewport = canvasWrapRef.current?.getBoundingClientRect();
    if (!firstStage || !viewport) return;
    const framing = flowInstance.setViewport(
      canvasEntryViewport(
        {
          entityType: firstStage.data.entityType,
          position: firstStage.position,
        },
        { width: viewport.width, height: viewport.height },
        nodeSize,
      ),
    );
    let cancelled = false;
    void framing.then((fitted) => {
      if (fitted && !cancelled) initialFitDoneRef.current = data.canvasViewId;
    });
    return () => {
      cancelled = true;
    };
  }, [data, nodes.length, flowInstance, focusRequest, focusTarget]);

  /** 手动执行 ELK 布局并应用；通过工具栏触发时同步落库。 */
  const applyLayout = useCallback(
    async (persist: boolean) => {
      const current = flowRef.current;
      if (!current || !data) return;
      const currentNodes = current.getNodes();
      const currentEdges = current.getEdges();
      if (currentNodes.length === 0) return;
      const { positions } = await layoutGraph(currentNodes as EntityFlowNode[], currentEdges);
      setAnimating(true);
      setNodes((prev) => prev.map((n) => ({ ...n, position: positions.get(n.id) ?? n.position })));
      window.setTimeout(() => {
        setAnimating(false);
        const firstStage = currentNodes.find((node) => node.data.phase === 'requirement') ?? currentNodes[0];
        const firstPosition = firstStage ? positions.get(firstStage.id) ?? firstStage.position : null;
        const viewport = canvasWrapRef.current?.getBoundingClientRect();
        if (firstStage && firstPosition && viewport) {
          void current.setViewport(
            canvasEntryViewport(
              {
                entityType: firstStage.data.entityType,
                position: firstPosition,
              },
              { width: viewport.width, height: viewport.height },
              nodeSize,
            ),
            { duration: 400 },
          );
        } else {
          void current.fitView({ minZoom: 0.5, maxZoom: 1.1, padding: 0.1, duration: 400 });
        }
      }, 320);
      if (persist && data.canvasViewId) {
        try {
          await api.updateCanvasLayout(data.canvasViewId, {
            layoutType: 'layered',
            nodes: [...positions.entries()].map(([nodeId, p]) => ({ nodeId, x: p.x, y: p.y })),
          });
        } catch (err) {
          toastApiError(err, '布局保存失败（本地已生效，刷新后可能回退）');
        }
      }
    },
    [data, setNodes],
  );

  // focus 查询完成后消费全局请求：目标可能原本不在默认 300 节点窗口内。
  useEffect(() => {
    if (!focusRequest || !focusTarget || !data || !flowInstance || isFetching || isError) return;
    if (!focusedCanvasNode) {
      setFocusTarget(null);
      clearFocusRequest();
      toast('目标不在当前图谱视图（可能在其他需求子图或尚未上图），已取消定位', 'info');
      return;
    }
    const viewport = canvasWrapRef.current?.getBoundingClientRect();
    const frame = canvasFocusFrame(
      data,
      focusedCanvasNode.id,
      { width: viewport?.width ?? 1, height: viewport?.height ?? 1 },
      nodeSize,
    );
    const size = nodeSize(focusedCanvasNode.entityType);
    let cancelled = false;
    void flowInstance.setCenter(
      frame?.x ?? focusedCanvasNode.position.x + size.width / 2,
      frame?.y ?? focusedCanvasNode.position.y + size.height / 2,
      {
        zoom: frame?.zoom ?? 1,
        duration: 600,
      },
    ).then((centered) => {
      if (!centered || cancelled) return;
      clearFocusRequest();
      setHighlightId(focusedCanvasNode.id);
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
      highlightTimerRef.current = window.setTimeout(() => {
        highlightTimerRef.current = null;
        setHighlightId(null);
      }, 2000);
    });
    return () => {
      cancelled = true;
    };
  }, [
    focusRequest,
    focusTarget,
    data,
    focusedCanvasNode,
    flowInstance,
    isFetching,
    isError,
    clearFocusRequest,
  ]);

  // 需求子图不包含搜索目标时，恢复该视图的默认窗口，避免一次定位失败阻断整个画布。
  useEffect(() => {
    if (!focusRequest || !focusTarget || !isError) return;
    if (!(error instanceof api.ApiError) || (error.status !== 400 && error.status !== 404)) return;
    setFocusTarget(null);
    clearFocusRequest();
    toast(error.message || '目标不属于当前图谱视图', 'info');
  }, [focusRequest, focusTarget, isError, error, clearFocusRequest]);

  // 拖拽结束保存位置：位置是纯视图状态，允许乐观（失败不回滚仅提示）
  const savePosition = useMutation({
    mutationFn: (input: { id: string; x: number; y: number }) =>
      api.updateCanvasNodePosition(input.id, { x: input.x, y: input.y }),
    onError: (err) => toastApiError(err, '节点位置保存失败（拖动位置未同步到服务器）'),
    onSettled: (_result, _error, input) => pendingPositionsRef.current.delete(input.id),
  });

  const onNodeDragStop = useCallback(
    (_e: unknown, node: EntityFlowNode) => {
      pendingPositionsRef.current.set(node.id, { x: node.position.x, y: node.position.y });
      savePosition.mutate({ id: node.id, x: node.position.x, y: node.position.y });
    },
    [savePosition],
  );

  const activateNode: CanvasNodeActivationHandler = useCallback((node, mode) => {
    const activation = resolveCanvasNodeActivation(node, mode);
    setSelectedNodeId(activation.selectedNodeId);
    if (activation.railPhase) setRailPhase(activation.railPhase);
    openDrawer(activation.drawerTarget, activation.drawerMode);
  }, [openDrawer]);

  const onNodeClick: NodeMouseHandler<EntityFlowNode> = useCallback(
    (_e, node) => activateNode(node, 'view'),
    [activateNode],
  );

  // 双击 = 打开抽屉并直接进入编辑态
  const onNodeDoubleClick: NodeMouseHandler<EntityFlowNode> = useCallback(
    (_e, node) => activateNode(node, 'edit'),
    [activateNode],
  );

  const focusWorkflowPhase = useCallback((phase: NonNullable<EntityNodeData['phase']>) => {
    const current = flowRef.current;
    if (!current) return;
    const candidates = current.getNodes().filter((node) => node.data.phase === phase);
    if (candidates.length === 0) return;
    const anchor = selectedNodeId ? current.getNode(selectedNodeId) : null;
    const target = candidates.find((node) => node.data.entityId === anchor?.data.entityId) ?? candidates[0];
    const size = nodeSize(target.data.entityType);
    const viewportWidth = canvasWrapRef.current?.getBoundingClientRect().width ?? window.innerWidth;
    const minimumZoom = viewportWidth <= 720 ? 0.86 : 0.8;
    setRailPhase(phase);
    void current.setCenter(
      target.position.x + size.width / 2,
      target.position.y + size.height / 2,
      { zoom: Math.max(current.getZoom(), minimumZoom), duration: 450 },
    );
    setHighlightId(target.id);
    if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => {
      highlightTimerRef.current = null;
      setHighlightId(null);
    }, 2000);
  }, [selectedNodeId]);

  const copySplitPrompt = () => {
    navigator.clipboard?.writeText(SPLIT_PROMPT).then(
      () => toast('拆分指令已复制，粘贴给你的 Agent 即可开工', 'success'),
      () => toast('复制失败，请手动复制', 'error'),
    );
  };

  const nextLimit = data ? nextCanvasNodeLimit(data, nodeLimit) : null;
  const recoverableFocusError = Boolean(
    focusTarget
    && error instanceof api.ApiError
    && (error.status === 400 || error.status === 404),
  );

  return (
    <div
      ref={canvasWrapRef}
      className="canvas-wrap"
      data-projection-revision={data?.projectionRevision}
    >
      {/* 重新布局时给节点位移加过渡（拖拽时不加，避免手感迟滞） */}
      {animating && (
        <style>{'.react-flow__node { transition: transform 300ms ease-out; }'}</style>
      )}
      <OfficeBackdrop />
      <CanvasNodeActivationContext.Provider value={activateNode}>
        <ReactFlow<EntityFlowNode, Edge>
          nodes={nodes}
          edges={edges}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          onInit={(instance) => {
            flowRef.current = instance;
            setFlowInstance(instance);
          }}
          onNodeDragStop={onNodeDragStop}
          onNodeClick={onNodeClick}
          onNodeDoubleClick={onNodeDoubleClick}
          onPaneClick={() => setSelectedNodeId(null)}
          minZoom={0.15}
          maxZoom={2}
          onlyRenderVisibleElements
          nodesConnectable={false}
          deleteKeyCode={null}
          proOptions={{ hideAttribution: false }}
        >
          <Background
            id="office-floor-grid"
            variant={BackgroundVariant.Lines}
            gap={32}
            size={0.45}
            color="var(--canvas-dot)"
          />
          <Controls showInteractive={false} position="bottom-left" />
          {/* MiniMap 左下与右下图例错位（key 随主题重建以刷新实色） */}
          <MiniMap
            key={theme}
            pannable
            zoomable
            position="bottom-left"
            style={{ marginLeft: 44 }}
            nodeColor={(n) => resolveToneColor(statusTone((n.data as EntityNodeData | undefined)?.status))}
            nodeStrokeWidth={2}
          />
        </ReactFlow>
      </CanvasNodeActivationContext.Provider>

      {/* 左上工具栏：状态过滤、布局和有界窗口控制 */}
      <div className="graph-toolbar">
        <span className="graph-toolbar__office" title="项目研发办公室">
          <Building2 aria-hidden="true" />
          <span>项目办公室</span>
        </span>
        <div className="graph-toolbar__segments" role="group" aria-label="按流程状态筛选">
          {FILTER_CHIPS.map((c) => (
            <button
              key={c.value}
              className={`graph-toolbar__segment${statusFilter === c.value ? ' is-active' : ''}`}
              aria-pressed={statusFilter === c.value}
              onClick={() => setStatusFilter(c.value)}
            >
              {c.label}
            </button>
          ))}
        </div>
        <span className="graph-toolbar__sep" />
        <button
          className="btn btn--sm graph-toolbar__layout"
          title="按完整研发流程重新排列"
          aria-label="按完整研发流程重新排列"
          onClick={() => void applyLayout(true)}
        >
          <LayoutGrid />
        </button>
        {data && (
          <>
            <span className="graph-toolbar__sep" />
            <span
              className="graph-toolbar__count"
              data-testid="canvas-window-count"
              title={`图谱投影 revision ${data.projectionRevision}`}
              aria-live="polite"
            >
              显示 <strong>{data.pageInfo.returned}</strong> / {data.pageInfo.total}
            </span>
            {nextLimit !== null && (
              <button
                className="btn btn--sm graph-toolbar__load"
                data-testid="canvas-load-more"
                disabled={isFetching}
                onClick={() => setNodeLimit(nextLimit)}
              >
                <Plus /> {isFetching ? '同步中…' : '加载更多'}
              </button>
            )}
            {data.pageInfo.hasMore && nextLimit === null && isFetching && (
              <button className="btn btn--sm graph-toolbar__load" data-testid="canvas-load-more" disabled>
                <Plus /> 加载中…
              </button>
            )}
            {data.pageInfo.hasMore && nextLimit === null && !isFetching && (
              <span className="graph-toolbar__limit" title="单个画布窗口最多显示 2,000 个节点">
                已达显示上限
              </span>
            )}
          </>
        )}
      </div>

      {workflowStageSummaries.some((stage) => stage.count > 0) && (
        <WorkflowStageRail
          summaries={workflowStageSummaries}
          activePhase={activeRailPhase}
          onSelect={focusWorkflowPhase}
        />
      )}

      <EdgeLegend />

      {isLoading && !data && <div className="canvas-overlay">图谱加载中…</div>}
      {isError && !recoverableFocusError && (
        <div className="canvas-overlay">
          <div className="canvas-overlay__card">
            <p>图谱加载失败：{error instanceof Error ? error.message : '未知错误'}</p>
            <button className="btn" onClick={() => refetch()}>重试</button>
          </div>
        </div>
      )}
      {data && data.nodes.length === 0 && !isLoading && (
        <div className="canvas-overlay canvas-overlay--soft">
          <div className="canvas-overlay__card">
            <AgentAvatar state="idle" size={64} name="待命中" />
            <p>图谱会随第一条需求生长</p>
            <span className="canvas-overlay__hint">创建需求后，让 Agent 拆分功能点与执行工作项，这里会形成完整研发流程</span>
            <div className="canvas-overlay__actions">
              <button className="btn btn--primary" onClick={() => navigate('/requirements')}>新建需求</button>
              <button className="btn" onClick={copySplitPrompt}>复制 Agent 拆分指令</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
