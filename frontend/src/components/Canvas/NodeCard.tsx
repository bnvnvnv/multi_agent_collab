/**
 * 图谱三级节点卡（UI 重设计 §5.2.2）：
 * - 需求 280×112（短编号 + 进度环 + 标题两行 + 状态/优先级）；
 * - 功能点 240×88（短编号 + 任务进度计数）；
 * - 任务 216×76（短编号 + Issue 角标"有红必有出处" + 右上角 Q 版小人）；
 * - 状态三通道：左侧 3px 色条（远看）+ 徽章文字（近看）+ 卡片描边
 *   （失败=红描边+脉冲[全画布限 3 处] / stale=灰虚线 / 冻结=紫 / 阻塞=橙）；
 * - 完成瞬间：绿描边闪一次 + 小人 celebrate 2s。
 */
import { memo, useEffect, useRef, useState } from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { useCanvasStore } from '../../state/canvas';
import { avatarStateFor, statusTone } from '../../utils/status';
import AgentAvatar from '../AgentAvatar/AgentAvatar';
import EntityIcon from '../EntityIcon';
import { PrioBadge, RefBadge } from '../RefBadge';
import StatusBadge from '../StatusBadge/StatusBadge';
import { entityRef } from '../../utils/refs';
import { entityLabel, type EntityFlowNode } from './canvasMapping';

/** 状态 → 描边类（第二视觉通道） */
function borderClass(status: string | undefined): string {
  const s = (status ?? '').toLowerCase();
  if (['test_failed', 'review_failed', 'problem', 'failed', 'ci_failed'].includes(s)) return 'st-fail';
  if (s === 'context_stale' || s === 'lease_expired') return 'st-stale';
  if (s === 'frozen') return 'st-frozen';
  if (s === 'blocked') return 'st-blocked';
  return '';
}

/** 需求卡进度环（done/total 任务） */
function ProgressRing({ done, total }: { done: number; total: number }) {
  const r = 7;
  const c = 2 * Math.PI * r;
  const ratio = total > 0 ? done / total : 0;
  return (
    <span className="gnode__progress" title={`任务完成 ${done}/${total}`}>
      <svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">
        <circle cx="9" cy="9" r={r} fill="none" stroke="var(--border)" strokeWidth="2.5" />
        <circle
          cx="9" cy="9" r={r} fill="none"
          stroke="var(--c-green)" strokeWidth="2.5" strokeLinecap="round"
          strokeDasharray={`${c * ratio} ${c}`}
          transform="rotate(-90 9 9)"
        />
      </svg>
      <span className="num">{done}/{total}</span>
    </span>
  );
}

function NodeCardInner({ data, selected }: NodeProps<EntityFlowNode>) {
  const { entityType, entityId, label, status, seq, priority, assignee, issues, progress, pulse } = data;
  const openDrawer = useCanvasStore((s) => s.openDrawer);
  const [celebrating, setCelebrating] = useState(false);
  const [doneFlash, setDoneFlash] = useState(false);
  const prevStatusRef = useRef(status);

  // "完成瞬间"检测：非绿 → 绿：小人 celebrate + 卡片绿描边闪一次
  useEffect(() => {
    const prev = prevStatusRef.current;
    prevStatusRef.current = status;
    if (prev !== status && statusTone(status) === 'green' && statusTone(prev) !== 'green') {
      setCelebrating(true);
      setDoneFlash(true);
      const t1 = window.setTimeout(() => setCelebrating(false), 2000);
      const t2 = window.setTimeout(() => setDoneFlash(false), 1300);
      return () => {
        window.clearTimeout(t1);
        window.clearTimeout(t2);
      };
    }
  }, [status]);

  const type = (entityType ?? '').toLowerCase();
  const tier = type === 'requirement' || type === 'feature' || type === 'task' ? type : 'generic';
  const aggTone = ((): string => {
    const agg = (data.aggregatedStatus ?? '').toLowerCase();
    return ['red', 'orange', 'yellow', 'gray', 'green', 'purple'].includes(agg) ? agg : statusTone(status);
  })();
  const avatarState = celebrating ? 'celebrate' : avatarStateFor(status);
  const showAvatar = type === 'task' && !!assignee;
  const openIssues = (issues ?? []).slice(0, 2);

  const classes = [
    'gnode',
    `gnode--${tier}`,
    borderClass(status),
    pulse ? 'is-pulse' : '',
    doneFlash ? 'is-done-flash' : '',
    selected ? 'is-selected' : '',
  ].filter(Boolean).join(' ');

  return (
    <div
      className={classes}
      tabIndex={0}
      role="button"
      aria-label={`${entityLabel(entityType)}：${label}`}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          openDrawer({ entityType, entityId, label, status }, 'view');
        }
      }}
    >
      <span className="gnode__bar" data-tone={aggTone} aria-hidden="true" />
      <Handle type="target" position={Position.Left} className="node-handle" isConnectable={false} />

      <div className="gnode__head">
        <EntityIcon entityType={entityType} />
        {seq != null ? <RefBadge entityType={type} seq={seq} /> : <span className="gnode__type">{entityLabel(entityType)}</span>}
        <span className="gnode__spacer" />
        {type === 'requirement' && progress && progress.total > 0 && (
          <ProgressRing done={progress.done} total={progress.total} />
        )}
        {type === 'feature' && progress && (
          <span className="gnode__progress num" title="任务完成数">{progress.done}/{progress.total} 任务</span>
        )}
      </div>

      <div className="gnode__title" title={label}>{label}</div>

      <div className="gnode__foot">
        <StatusBadge status={status} size="small" />
        {priority && tier !== 'feature' && <PrioBadge priority={priority} />}
        {openIssues.length > 0 && (
          <span className="gnode__issues" title="未了结的关联问题">
            {openIssues.map((iss) => (
              <span
                key={iss.id}
                className="gnode__issue-ref"
                onClick={(e) => {
                  e.stopPropagation();
                  openDrawer({ entityType: 'issue', entityId: iss.id, taskId: entityId }, 'view');
                }}
              >
                {entityRef('issue', iss.seq) ?? 'ISS'}
              </span>
            ))}
          </span>
        )}
      </div>

      {showAvatar && (
        <>
          <span className="gnode__avatar">
            <AgentAvatar state={avatarState} role="dev" size={40} name={assignee!.name} />
          </span>
          <span className="gnode__avatar-name">{assignee!.name}</span>
        </>
      )}
      <Handle type="source" position={Position.Right} className="node-handle" isConnectable={false} />
    </div>
  );
}

/** memo：拖拽/缩放时避免无关节点重渲染 */
const NodeCard = memo(NodeCardInner);
export default NodeCard;
