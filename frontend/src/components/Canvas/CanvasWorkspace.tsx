/**
 * React Flow 画布封装：
 * - 加载 GET /canvas 数据并渲染节点/边（Background/Controls/MiniMap）；
 * - 拖拽结束 PATCH /canvas/nodes/{id} 保存位置（唯一允许的乐观更新，失败 toast 提示）；
 * - 单击节点开详情抽屉，双击开抽屉并直接进编辑态；
 * - 消费全局搜索的定位请求：setCenter 居中 + 2s 高亮描边（P0-9）；
 * - 状态过滤：不匹配节点 opacity 降至 0.15；
 * - 画布角落连线颜色图例（可折叠）；
 * - onlyRenderVisibleElements 视口裁剪，保障大图性能。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  Background,
  BackgroundVariant,
  Controls,
  MiniMap,
  ReactFlow,
  useEdgesState,
  useNodesState,
  type Edge,
  type NodeMouseHandler,
  type NodeTypes,
  type ReactFlowInstance,
} from '@xyflow/react';
import * as api from '../../api/client';
import { navigate } from '../../hooks/useHashRoute';
import { useCanvasStore, type CanvasFilter } from '../../state/canvas';
import { toast, toastApiError } from '../../state/ui';
import { STATUS_COLORS, statusTone } from '../../utils/status';
import NodeCard from './NodeCard';
import { toFlowEdges, toFlowNodes, type EntityFlowNode, type EntityNodeData } from './canvasMapping';

/** nodeTypes 必须模块级常量，避免 React Flow 每次渲染重建 */
const nodeTypes: NodeTypes = { entityCard: NodeCard };

/** 评审中类状态（过滤 chips 的"待评审"档） */
const REVIEW_STATUSES = new Set(['submitted_for_review', 'reviewing', 'design_reviewing', 'code_reviewing']);

/** 节点是否匹配当前过滤档位 */
function matchesFilter(data: EntityNodeData, filter: CanvasFilter): boolean {
  if (filter === 'all') return true;
  const s = (data.status ?? '').toLowerCase();
  if (filter === 'red') return statusTone(s) === 'red' || (data.aggregatedStatus ?? '').toLowerCase() === 'red';
  if (filter === 'review') return REVIEW_STATUSES.has(s);
  // active：进行中（黄色调，且不属于待评审档）
  return statusTone(s) === 'yellow' && !REVIEW_STATUSES.has(s);
}

/** 连线颜色图例（可折叠小面板，P1） */
function EdgeLegend() {
  const [collapsed, setCollapsed] = useState(false);
  const items: Array<{ label: string; color: string; dash?: boolean }> = [
    { label: '归属关系', color: '#C2C8D0' },
    { label: '依赖', color: STATUS_COLORS.gray, dash: true },
    { label: '冲突', color: STATUS_COLORS.orange, dash: true },
    { label: '阻塞 / 失败', color: STATUS_COLORS.red },
    { label: '跨需求引用', color: STATUS_COLORS.purple },
    { label: '历史 / 废弃', color: '#D5DAE1' },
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

export interface CanvasWorkspaceProps {
  projectId: string;
  requirementId?: string;
}

export default function CanvasWorkspace({ projectId, requirementId }: CanvasWorkspaceProps) {
  const openDrawer = useCanvasStore((s) => s.openDrawer);
  const statusFilter = useCanvasStore((s) => s.statusFilter);
  const focusRequest = useCanvasStore((s) => s.focusRequest);
  const clearFocusRequest = useCanvasStore((s) => s.clearFocusRequest);
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['canvas', projectId, requirementId ?? null],
    queryFn: () => api.getCanvas(projectId, requirementId),
  });

  const [nodes, setNodes, onNodesChange] = useNodesState<EntityFlowNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);
  /** 搜索定位后 2s 高亮的节点 id */
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const flowRef = useRef<ReactFlowInstance<EntityFlowNode, Edge> | null>(null);

  // 服务端数据到达/变化时重建节点（SSE 局部更新会改 query cache，同样走这里）；
  // 过滤与高亮通过 className 施加，不改动业务数据
  useEffect(() => {
    if (!data) return;
    setNodes(
      toFlowNodes(data.nodes).map((n) => ({
        ...n,
        className: [
          matchesFilter(n.data, statusFilter) ? '' : 'is-filtered-out',
          n.id === highlightId ? 'is-search-hit' : '',
        ].join(' ').trim() || undefined,
      })),
    );
    setEdges(toFlowEdges(data.edges));
  }, [data, statusFilter, highlightId, setNodes, setEdges]);

  // 消费全局搜索定位请求：找到节点 → setCenter 居中 + 2s 高亮描边；
  // 目标不在当前画布时给出可见反馈并放弃请求（避免旧请求潜伏导致此后"幽灵跳视口"）
  useEffect(() => {
    if (!focusRequest || !data) return;
    const node = data.nodes.find(
      (n) => n.entityType === focusRequest.entityType && n.entityId === focusRequest.entityId,
    );
    if (!node) {
      clearFocusRequest();
      toast('目标不在当前画布视图（可能在其他需求子图或尚未上图），已取消定位', 'info');
      return;
    }
    clearFocusRequest();
    // 节点尺寸 240x96，中心点偏移到卡片中央
    flowRef.current?.setCenter(node.position.x + 120, node.position.y + 48, { zoom: 1, duration: 600 });
    setHighlightId(node.id);
    const t = window.setTimeout(() => setHighlightId(null), 2000);
    return () => window.clearTimeout(t);
  }, [focusRequest, data, clearFocusRequest]);

  // 拖拽结束保存位置：位置是纯视图状态，允许乐观（本地已生效，失败不回滚仅 toast 提示）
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
      openDrawer(
        { entityType: node.data.entityType, entityId: node.data.entityId, label: node.data.label, status: node.data.status },
        'view',
      );
    },
    [openDrawer],
  );

  // 双击 = 打开抽屉并直接进入 MarkdownEditor 编辑态（不在画布节点上就地编辑）
  const onNodeDoubleClick: NodeMouseHandler<EntityFlowNode> = useCallback(
    (_e, node) => {
      openDrawer(
        { entityType: node.data.entityType, entityId: node.data.entityId, label: node.data.label, status: node.data.status },
        'edit',
      );
    },
    [openDrawer],
  );

  return (
    <div className="canvas-wrap">
      <ReactFlow<EntityFlowNode, Edge>
        nodes={nodes}
        edges={edges}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        nodeTypes={nodeTypes}
        onInit={(instance) => {
          flowRef.current = instance;
        }}
        onNodeDragStop={onNodeDragStop}
        onNodeClick={onNodeClick}
        onNodeDoubleClick={onNodeDoubleClick}
        fitView
        minZoom={0.15}
        maxZoom={2}
        onlyRenderVisibleElements
        nodesConnectable={false}
        deleteKeyCode={null}
        proOptions={{ hideAttribution: false }}
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1.5} color="#D8DDE6" />
        <Controls showInteractive={false} />
        <MiniMap
          pannable
          zoomable
          nodeColor={(n) => STATUS_COLORS[statusTone((n.data as EntityNodeData | undefined)?.status)]}
          nodeStrokeWidth={2}
        />
      </ReactFlow>

      {/* 连线颜色图例（右下角，可折叠） */}
      <EdgeLegend />

      {isLoading && <div className="canvas-overlay">画布加载中…</div>}
      {isError && (
        <div className="canvas-overlay">
          <div className="canvas-overlay__card">
            <p>画布加载失败：{error instanceof Error ? error.message : '未知错误'}</p>
            <button className="btn" onClick={() => refetch()}>重试</button>
          </div>
        </div>
      )}
      {data && data.nodes.length === 0 && !isLoading && (
        <div className="canvas-overlay canvas-overlay--soft">
          <div className="canvas-overlay__card">
            <p>当前{requirementId ? '需求' : '项目'}暂无画布节点</p>
            <button className="btn btn--primary" onClick={() => navigate('/requirements')}>
              去创建需求
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
