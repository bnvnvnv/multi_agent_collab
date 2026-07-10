/**
 * 短编号徽标（REQ-12 / TASK-47）：等宽字体、点击复制（Agent 对话引用刚需）；无 seq 不渲染。
 * 优先级徽标：critical/high/medium/low → P0-P3。
 */
import { toast } from '../state/ui';
import { entityRef } from '../utils/refs';
import { priorityLabel } from '../utils/status';

export function RefBadge({ entityType, seq }: { entityType: string; seq: number | undefined | null }) {
  const ref = entityRef(entityType, seq);
  if (!ref) return null;
  return (
    <span
      className="ref-badge"
      title={`点击复制 ${ref}`}
      onClick={(e) => {
        e.stopPropagation();
        navigator.clipboard?.writeText(ref).then(() => toast(`已复制 ${ref}`, 'success'), () => {});
      }}
    >
      {ref}
    </span>
  );
}

export function PrioBadge({ priority }: { priority: string | undefined | null }) {
  const label = priorityLabel(priority);
  if (!label) return null;
  return <span className={`prio-badge prio-badge--${label.toLowerCase()}`}>{label}</span>;
}
