/**
 * 图谱画布（UI 重设计 §5.2）：
 * - elkjs layered 自动布局：radial 旧视图首载自动转排并落库；工具栏"重新布局"一键回排（300ms 过渡）；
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
import { LayoutGrid, Zap } from 'lucide-react';
import * as api from '../../api/client';
import { navigate } from '../../hooks/useHashRoute';
import { useCanvasStore, type CanvasFilter } from '../../state/canvas';
import { useThemeStore } from '../../state/theme';
import { toast, toastApiError } from '../../state/ui';
import { resolveToneColor, statusTone } from '../../utils/status';
import AgentAvatar from '../AgentAvatar/AgentAvatar';
import NodeCard from './NodeCard';
import { layoutGraph } from './layout';
import { nodeSize, toFlowEdges, toFlowNodes, type EntityFlowNode, type EntityNodeData } from './canvasMapping';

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
1. 领取需求并拆分为功能点与开发任务（每个任务给出目标/边界/完成标准）；
2. 拆分完成后提交需求评审。项目与鉴权信息见环境变量。`;

export interface CanvasWorkspaceProps {
  projectId: string;
  requirementId?: string;
}

export default function CanvasWorkspace({ projectId, requirementId }: CanvasWorkspaceProps) {
  const openDrawer = useCanvasStore((s) => s.openDrawer);
  const statusFilter = useCanvasStore((s) => s.statusFilter);
  const setStatusFilter = useCanvasStore((s) => s.setStatusFilter);
  const focusRequest = useCanvasStore((s) => s.focusRequest);
  const clearFocusRequest = useCanvasStore((s) => s.clearFocusRequest);
  const theme = useThemeStore((s) => s.resolved);
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['canvas', projectId, requirementId ?? null],
    queryFn: () => api.getCanvas(projectId, requirementId),
  });

  const [nodes, setNodes, onNodesChange] = useNodesState<EntityFlowNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  /** 搜索定位后 2s 高亮的节点 id */
  const [highlightId, setHighlightId] = useState<string | null>(null);
  /** 选中节点（聚焦模式：无关节点降透明度） */
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  /** 重新布局的 300ms 位移过渡开关 */
  const [animating, setAnimating] = useState(false);
  const flowRef = useRef<ReactFlowInstance<EntityFlowNode, Edge> | null>(null);
  /** radial 旧视图只自动转排一次 */
  const autoLayoutDoneRef = useRef<string | null>(null);

  /** 与选中节点直接相连的节点/边集合（聚焦模式）。
      注意基于服务端 data.edges 计算而非 edges state——后者由下方 effect 重建，
      依赖它会形成 setEdges → related 变化 → effect → setEdges 的无限循环 */
  const related = useMemo(() => {
    if (!selectedNodeId || !data) return null;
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
      flowNodes.map((n) => ({
        ...n,
        data: { ...n.data, pulse: pulseIds.has(n.id) },
        className: [
          matchesFilter(n.data, statusFilter) ? '' : 'is-filtered-out',
          n.id === highlightId ? 'is-search-hit' : '',
          related && !related.nodeIds.has(n.id) ? 'is-dimmed' : '',
        ].join(' ').trim() || undefined,
      })),
    );
    setEdges(
      toFlowEdges(data.edges).map((e) => ({
        ...e,
        className: related && !related.edgeIds.has(e.id) ? 'is-dimmed' : undefined,
      })),
    );
  }, [data, statusFilter, highlightId, related, setNodes, setEdges]);

  /** 执行 elk 布局并应用 + 落库（首载转排与"重新布局"按钮共用） */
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
        current.fitView({ maxZoom: 1.1, padding: 0.15, duration: 400 });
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

  // 旧 radial 视图首载自动转为分层布局并落库（每视图一次）
  useEffect(() => {
    if (!data || !data.canvasViewId || data.nodes.length === 0) return;
    if (data.layoutType !== 'radial') return;
    if (autoLayoutDoneRef.current === data.canvasViewId) return;
    autoLayoutDoneRef.current = data.canvasViewId;
    // 等 nodes 状态就绪后执行
    window.setTimeout(() => void applyLayout(true), 50);
  }, [data, applyLayout]);

  // 消费全局搜索定位请求：找到节点 → setCenter 居中 + 2s 高亮描边
  useEffect(() => {
    if (!focusRequest || !data) return;
    const node = data.nodes.find(
      (n) => n.entityType === focusRequest.entityType && n.entityId === focusRequest.entityId,
    );
    if (!node) {
      clearFocusRequest();
      toast('目标不在当前图谱视图（可能在其他需求子图或尚未上图），已取消定位', 'info');
      return;
    }
    clearFocusRequest();
    const size = nodeSize(node.entityType);
    flowRef.current?.setCenter(node.position.x + size.width / 2, node.position.y + size.height / 2, {
      zoom: 1,
      duration: 600,
    });
    setHighlightId(node.id);
    const t = window.setTimeout(() => setHighlightId(null), 2000);
    return () => window.clearTimeout(t);
  }, [focusRequest, data, clearFocusRequest]);

  // 拖拽结束保存位置：位置是纯视图状态，允许乐观（失败不回滚仅提示）
  const savePosition = useMutation({
    mutationFn: (input: { id: string; x: number; y: number }) =>
      api.updateCanvasNodePosition(input.id, { x: input.x, y: input.y }),
    onError: (err) => toastApiError(err, '节点位置保存失败（拖动位置未同步到服务器）'),
  });

  const onNodeDragStop = useCallback(
    (_e: unknown, node: EntityFlowNode) => {
      savePosition.mutate({ id: node.id, x: node.position.x, y: node.position.y });
    },
    [savePosition],
  );

  const onNodeClick: NodeMouseHandler<EntityFlowNode> = useCallback(
    (_e, node) => {
      setSelectedNodeId(node.id);
      openDrawer(
        { entityType: node.data.entityType, entityId: node.data.entityId, label: node.data.label, status: node.data.status },
        'view',
      );
    },
    [openDrawer],
  );

  // 双击 = 打开抽屉并直接进入编辑态
  const onNodeDoubleClick: NodeMouseHandler<EntityFlowNode> = useCallback(
    (_e, node) => {
      openDrawer(
        { entityType: node.data.entityType, entityId: node.data.entityId, label: node.data.label, status: node.data.status },
        'edit',
      );
    },
    [openDrawer],
  );

  const copySplitPrompt = () => {
    navigator.clipboard?.writeText(SPLIT_PROMPT).then(
      () => toast('拆分指令已复制，粘贴给你的 Agent 即可开工', 'success'),
      () => toast('复制失败，请手动复制', 'error'),
    );
  };

  return (
    <div className="canvas-wrap" style={animating ? undefined : undefined}>
      {/* 重新布局时给节点位移加过渡（拖拽时不加，避免手感迟滞） */}
      {animating && (
        <style>{'.react-flow__node { transition: transform 300ms ease-out; }'}</style>
      )}
      <ReactFlow<EntityFlowNode, Edge>
        nodes={nodes}
        edges={edges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onInit={(instance) => {
          flowRef.current = instance;
        }}
        onNodeDragStop={onNodeDragStop}
        onNodeClick={onNodeClick}
        onNodeDoubleClick={onNodeDoubleClick}
        onPaneClick={() => setSelectedNodeId(null)}
        fitView
        fitViewOptions={{ maxZoom: 1.1, padding: 0.15 }}
        minZoom={0.15}
        maxZoom={2}
        onlyRenderVisibleElements
        nodesConnectable={false}
        deleteKeyCode={null}
        proOptions={{ hideAttribution: false }}
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1.5} color="var(--canvas-dot)" />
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

      {/* 左上工具栏：状态过滤 + 重新布局 */}
      <div className="graph-toolbar">
        {FILTER_CHIPS.map((c) => (
          <button
            key={c.value}
            className={`btn btn--sm${statusFilter === c.value ? ' btn--active' : ''}`}
            onClick={() => setStatusFilter(c.value)}
          >
            {c.label}
          </button>
        ))}
        <span className="graph-toolbar__sep" />
        <button className="btn btn--sm" title="按 需求→功能点→任务 重新分层排列" onClick={() => void applyLayout(true)}>
          <LayoutGrid /> 重新布局
        </button>
      </div>

      <EdgeLegend />

      {isLoading && <div className="canvas-overlay">图谱加载中…</div>}
      {isError && (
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
            <span className="canvas-overlay__hint">创建需求后，让 Agent 拆分功能点与任务，这里会长出完整的项目图谱</span>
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
