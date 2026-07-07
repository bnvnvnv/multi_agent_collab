/**
 * 自定义画布节点卡片（收起态 240x96）：
 * - 图标 + 实体类型 + 名称 + StatusBadge + Q 版小人；
 * - 描边色 = aggregatedStatus 聚合档位色（选中时黑色描边）；
 * - 小人四态绑定：in_progress/testing/code_reviewing 等 → busy；
 *   test_failed/review_failed/problem → error；变绿(done)瞬间 → celebrate 2s 后回 idle。
 */
import { memo, useEffect, useRef, useState } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { STATUS_COLORS, aggregatedTone, avatarStateFor, statusTone } from '../../utils/status';
import AgentAvatar from '../AgentAvatar/AgentAvatar';
import StatusBadge from '../StatusBadge/StatusBadge';
import { avatarRoleFor, entityIcon, entityLabel, type EntityFlowNode } from './canvasMapping';

function NodeCardInner({ data, selected }: NodeProps<EntityFlowNode>) {
  const { entityType, label, status, aggregatedStatus } = data;
  const [celebrating, setCelebrating] = useState(false);
  const prevStatusRef = useRef(status);

  // "完成瞬间"检测：状态由非绿变绿 → celebrate 播放 2s 后回 idle
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = status;
    if (prev !== status && statusTone(status) === 'green' && statusTone(prev) !== 'green') {
      setCelebrating(true);
      const t = window.setTimeout(() => setCelebrating(false), 2000);
      return () => window.clearTimeout(t);
    }
  }, [status]);

  const tone = statusTone(status);
  const aggTone = aggregatedTone(aggregatedStatus, status);
  const borderColor = selected ? '#1F2328' : STATUS_COLORS[aggTone];
  const avatarState = celebrating ? 'celebrate' : avatarStateFor(status);

  return (
    <div
      className={`node-card tone-${tone}${selected ? ' is-selected' : ''}`}
      style={{ borderColor }}
      tabIndex={0}
    >
      {/* 业务连线由后端下发，画布上不可手动连线；Handle 仅作为边的锚点 */}
      <Handle type="target" position={Position.Left} className="node-handle" isConnectable={false} />
      <div className="node-card__main">
        <div className="node-card__head">
          <span className="node-card__icon" aria-hidden="true">{entityIcon(entityType)}</span>
          <span className="node-card__type">{entityLabel(entityType)}</span>
        </div>
        <div className="node-card__title" title={label}>{label}</div>
        <StatusBadge status={status} size="small" />
      </div>
      <div className="node-card__avatar">
        <AgentAvatar state={avatarState} role={avatarRoleFor(entityType)} size={44} />
      </div>
      <Handle type="source" position={Position.Right} className="node-handle" isConnectable={false} />
    </div>
  );
}

/** memo：拖拽/缩放时避免无关节点重渲染 */
const NodeCard = memo(NodeCardInner);
export default NodeCard;
