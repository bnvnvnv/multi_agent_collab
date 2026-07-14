import type { CanvasWorkflowWorker } from '../../api/types';

const ROLE_LABEL: Record<CanvasWorkflowWorker['role'], string> = {
  analyst: '需求',
  design: '设计',
  dev: '开发',
  test: '测试',
  review: '评审',
};

const STATE_LABEL: Record<CanvasWorkflowWorker['state'], string> = {
  idle: '待命',
  busy: '工作中',
  error: '处理中断',
  celebrate: '已完成',
};

interface OfficeWorkstationProps {
  worker: CanvasWorkflowWorker;
  state?: CanvasWorkflowWorker['state'];
  celebrating?: boolean;
}

/** Persisted completion keeps the workstation visibly complete; CSS bounds the jump animation. */
export function workerPresentationState(
  persisted: CanvasWorkflowWorker['state'],
  celebrating: boolean,
): CanvasWorkflowWorker['state'] {
  if (celebrating) return 'celebrate';
  return persisted;
}

/** 120x88 的完整坐席场景；缩小时仍保留人物、椅子、桌子和电脑的空间关系。 */
export default function OfficeWorkstation({
  worker,
  state = worker.state,
  celebrating = false,
}: OfficeWorkstationProps) {
  const stateLabel = STATE_LABEL[state];
  return (
    <div
      className={`office-seat office-seat--${state}${celebrating ? ' is-celebrating' : ''}`}
      data-worker-role={worker.role}
      data-worker-state={state}
      aria-label={`${worker.name}，${ROLE_LABEL[worker.role]} Agent，${stateLabel}`}
    >
      <svg
        className="office-seat__scene"
        viewBox="0 0 120 88"
        role="img"
        aria-hidden="true"
        focusable="false"
      >
        <ellipse cx="54" cy="83" rx="48" ry="3" fill="var(--c-gray-soft)" />

        <g className="office-seat__chair">
          <rect x="13" y="27" width="17" height="30" rx="8" fill="var(--office-chair)" />
          <rect x="18" y="52" width="26" height="7" rx="3.5" fill="var(--office-chair)" />
          <path d="M31 59v11m-8 10 8-10 9 10" fill="none" stroke="var(--office-chair)" strokeLinecap="round" strokeWidth="3.5" />
        </g>

        <g className="office-seat__person">
          <g className="office-seat__legs">
            <path d="M33 57c6 1 12 3 19 6" fill="none" stroke="var(--office-pants)" strokeLinecap="round" strokeWidth="8" />
          </g>
          <path d="M23 63c-2-13 3-24 12-24s13 11 12 24z" fill="var(--worker-shirt)" />
          <g className="office-seat__head">
            <circle cx="35" cy="30" r="9.5" fill="var(--office-skin)" />
            <path d="M25 30c-1-9 5-14 11-14 6 0 11 5 10 11-4-4-8-4-12-2-3 2-6 3-9 5z" fill="var(--office-hair)" />
            <circle cx="41" cy="30" r="1.4" fill="var(--office-hair)" />
            <path className="office-seat__sweat" d="M47 21c3 4 1 6-1 5-2-1-1-3 1-5z" fill="var(--primary)" />
          </g>
        </g>

        <g className="office-seat__desk">
          <rect className="office-seat__desktop" x="50" y="60" width="66" height="8" rx="2" fill="var(--office-desk)" stroke="var(--office-desk-edge)" strokeWidth="1.2" />
          <rect x="55" y="68" width="5" height="16" rx="1.5" fill="var(--office-desk-edge)" />
          <rect x="106" y="68" width="5" height="16" rx="1.5" fill="var(--office-desk-edge)" />
        </g>

        <g className="office-seat__computer">
          <path d="M97 44v11m-7 5h14" fill="none" stroke="var(--office-monitor)" strokeLinecap="round" strokeWidth="3.5" />
          <rect className="office-seat__monitor" x="80" y="15" width="34" height="30" rx="4" fill="var(--office-monitor)" />
          <rect className="office-seat__screen" x="84" y="19" width="26" height="22" rx="2" fill="var(--office-screen)" />
          <path className="office-seat__screen-code" d="M88 25h15m-15 5h9m-9 5h17" fill="none" stroke="var(--primary)" strokeLinecap="round" strokeWidth="2" />
          <path className="office-seat__keyboard" d="M54 54h27l4 6H50z" fill="var(--surface-2)" stroke="var(--office-monitor)" strokeWidth="1.4" />
        </g>

        <g className="office-seat__arms">
          <path className="office-seat__arm office-seat__arm--back" d="M40 45c9 3 16 6 23 11" fill="none" stroke="var(--worker-shirt)" strokeLinecap="round" strokeWidth="7" />
          <path className="office-seat__arm office-seat__arm--front" d="M42 49c9 3 16 6 23 9" fill="none" stroke="var(--worker-shirt)" strokeLinecap="round" strokeWidth="7" />
          <circle cx="64" cy="57" r="3.2" fill="var(--office-skin)" />
          <circle cx="66" cy="57" r="3.2" fill="var(--office-skin)" />
        </g>

        <g className="office-seat__celebration" fill="var(--c-yellow)">
          <path d="M16 15l1.6 3.2 3.4.6-2.6 2.3.7 3.4-3-1.8-3 1.8.7-3.4-2.6-2.3 3.4-.6zM59 9l1.3 2.6 2.9.5-2.2 2 .6 2.9-2.6-1.5-2.6 1.5.6-2.9-2.2-2 2.9-.5z" />
        </g>
      </svg>
      <span className="office-seat__name" title={worker.name}>{worker.name}</span>
      <span className="office-seat__meta">{ROLE_LABEL[worker.role]} · {stateLabel}</span>
    </div>
  );
}
