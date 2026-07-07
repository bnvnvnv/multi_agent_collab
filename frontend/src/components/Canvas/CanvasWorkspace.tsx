/**
 * React Flow 画布封装：
 * - 加载 GET /canvas 数据并渲染节点/边（Background/Controls/MiniMap）；
 * - 拖拽结束 PATCH /canvas/nodes/{id} 保存位置（唯一允许的乐观更新）；
 * - 单击节点开详情抽屉，双击开抽屉并直接进编辑态；
 * - onlyRenderVisibleElements 视口裁剪，保障大图性能。
 */
import { useCallback, useEffect } from 'react';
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
} from '@xyflow/react';
import * as api from '../../api/client';
import { useCanvasStore } from '../../state/canvas';
import { STATUS_COLORS, statusTone } from '../../utils/status';
import NodeCard from './NodeCard';
import { toFlowEdges, toFlowNodes, type EntityFlowNode, type EntityNodeData } from './canvasMapping';

/** nodeTypes 必须模块级常量，避免 React Flow 每次渲染重建 */
const nodeTypes: NodeTypes = { entityCard: NodeCard };

export interface CanvasWorkspaceProps {
  projectId: string;
  requirementId?: string;
}

export default function CanvasWorkspace({ projectId, requirementId }: CanvasWorkspaceProps) {
  const openDrawer = useCanvasStore((s) => s.openDrawer);
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['canvas', projectId, requirementId ?? null],
    queryFn: () => api.getCanvas(projectId, requirementId),
  });

  const [nodes, setNodes, onNodesChange] = useNodesState<EntityFlowNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>([]);

  // 服务端数据到达/变化时重建节点（SSE 局部更新会改 query cache，同样走这里）
  useEffect(() => {
    if (!data) return;
    setNodes(toFlowNodes(data.nodes));
    setEdges(toFlowEdges(data.edges));
  }, [data, setNodes, setEdges]);

  // 拖拽结束保存位置：位置是纯视图状态，允许乐观（本地已生效，失败不回滚仅提示）
  const savePosition = useMutation({
    mutationFn: (input: { id: string; x: number; y: number }) =>
      api.updateCanvasNodePosition(input.id, { x: input.x, y: input.y }),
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
          当前{requirementId ? '需求' : '项目'}暂无画布节点，请先在需求列表创建需求
        </div>
      )}
    </div>
  );
}
