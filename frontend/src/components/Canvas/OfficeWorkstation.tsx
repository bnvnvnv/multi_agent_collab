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
        <ellipse cx="61" cy="84" rx="53" ry="3" fill="var(--c-gray-soft)" />

        <g className="office-seat__chair">
          <rect x="5" y="27" width="31" height="39" rx="9" fill="var(--office-chair)" stroke="var(--office-monitor)" strokeWidth="1.5" />
          <rect x="16" y="59" width="33" height="8" rx="4" fill="var(--office-chair)" stroke="var(--office-monitor)" strokeWidth="1.5" />
          <path d="M27 66v12m-11 6 11-6 12 6M27 78l-1 6" fill="none" stroke="var(--office-chair)" strokeLinecap="round" strokeWidth="4" />
          <circle cx="15" cy="84" r="2" fill="var(--office-chair)" />
          <circle cx="39" cy="84" r="2" fill="var(--office-chair)" />
        </g>

        <g className="office-seat__person">
          <g className="office-seat__legs">
            <path d="M31 56c7 2 16 4 24 9l3 13" fill="none" stroke="var(--office-pants)" strokeLinecap="round" strokeWidth="9" />
            <path d="M38 55c8 0 15 2 22 7l12 12" fill="none" stroke="var(--office-pants)" strokeLinecap="round" strokeWidth="9" />
            <path d="M52 80h13c2 0 3 2 1 3H53z" fill="var(--office-hair)" />
            <path d="M69 75h13c2 1 2 3 0 4H70z" fill="var(--office-hair)" />
          </g>
          <path d="M25 36c3-5 15-6 20-1 5 6 7 15 7 25H27c-3-8-5-17-2-24z" fill="var(--worker-shirt)" stroke="var(--worker-shirt)" />
          <g className="office-seat__head">
            <circle cx="35" cy="24" r="13" fill="var(--office-skin)" />
            <path d="M23 25c-2-9 4-16 13-16 8 0 13 5 13 12-5-4-12-4-17-1-2 2-4 4-9 5z" fill="var(--office-hair)" />
            <circle cx="42" cy="24" r="1.5" fill="var(--office-hair)" />
            <path d="M42 29q3 2 5-1" fill="none" stroke="var(--office-hair)" strokeLinecap="round" strokeWidth="1.4" />
            <path className="office-seat__sweat" d="M50 12c5 6 2 9-1 8-3-2-1-5 1-8z" fill="var(--primary)" />
          </g>
        </g>

        <g className="office-seat__desk">
          <rect className="office-seat__desktop" x="51" y="59" width="67" height="9" rx="2" fill="var(--office-desk)" stroke="var(--office-desk-edge)" strokeWidth="1.5" />
          <rect x="57" y="67" width="6" height="18" rx="2" fill="var(--office-desk-edge)" />
          <rect x="108" y="67" width="6" height="18" rx="2" fill="var(--office-desk-edge)" />
        </g>

        <g className="office-seat__computer">
          <rect className="office-seat__monitor" x="78" y="12" width="38" height="33" rx="4" fill="var(--office-monitor)" />
          <rect className="office-seat__screen" x="82" y="16" width="30" height="23" rx="2" fill="var(--office-screen)" />
          <path className="office-seat__screen-code" d="M86 21h17m-17 5h12m-12 5h20" fill="none" stroke="var(--primary)" strokeLinecap="round" strokeWidth="2" />
          <path d="M97 45v9m-9 3h18" fill="none" stroke="var(--office-monitor)" strokeLinecap="round" strokeWidth="4" />
          <path className="office-seat__keyboard" d="M57 52h31l5 7H54z" fill="var(--surface-2)" stroke="var(--office-monitor)" strokeWidth="2" />
          <path d="M61 55h23m-20 2h24" fill="none" stroke="var(--office-monitor)" />
        </g>

        <g className="office-seat__arms">
          <path className="office-seat__arm office-seat__arm--back" d="M39 41c8 5 13 10 21 15" fill="none" stroke="var(--worker-shirt)" strokeLinecap="round" strokeWidth="8" />
          <path className="office-seat__arm office-seat__arm--front" d="M44 43c8 7 15 11 25 13" fill="none" stroke="var(--worker-shirt)" strokeLinecap="round" strokeWidth="8" />
          <circle cx="60" cy="56" r="3.5" fill="var(--office-skin)" />
          <circle cx="69" cy="56" r="3.5" fill="var(--office-skin)" />
        </g>

        <g className="office-seat__celebration" fill="var(--c-yellow)">
          <path d="M18 16l2 4 4 1-4 2-2 4-2-4-4-2 4-1zM62 9l2 3 3 1-3 2-2 3-2-3-3-2 3-1z" />
        </g>
      </svg>
      <span className="office-seat__name" title={worker.name}>{worker.name}</span>
      <span className="office-seat__meta">{ROLE_LABEL[worker.role]} · {stateLabel}</span>
    </div>
  );
}
