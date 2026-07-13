import {
  BadgeCheck,
  Blocks,
  ClipboardList,
  Code2,
  FilePenLine,
  FlaskConical,
  type LucideIcon,
} from 'lucide-react';
import type { CanvasWorkflowPhase } from '../../api/types';
import { aggregatedTone, STATUS_COLORS, type StatusTone } from '../../utils/status';
import {
  workflowStageReviewState,
  workflowStageReviewStateLabel,
} from '../../utils/stageReview';
import type { CSSProperties } from 'react';
import type { EntityFlowNode } from './canvasMapping';

const RAIL_STYLE: CSSProperties = {
  position: 'absolute',
  zIndex: 6,
  top: 58,
  right: 12,
  left: 12,
  overflow: 'hidden',
  background: 'color-mix(in srgb, var(--surface) 96%, transparent)',
  border: '1px solid var(--border-strong)',
  borderRadius: 6,
  boxShadow: 'var(--shadow-sm)',
};
const LIST_STYLE: CSSProperties = {
  display: 'grid',
  gridTemplateColumns: 'repeat(6, minmax(0, 1fr))',
  margin: 0,
  padding: 0,
  listStyle: 'none',
};
const BUTTON_STYLE: CSSProperties = {
  position: 'relative',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  justifyContent: 'center',
  gap: 2,
  width: '100%',
  minHeight: 45,
  padding: '3px 2px 6px',
  border: 0,
  color: 'var(--text-sub)',
  font: 'inherit',
  cursor: 'pointer',
};
const STEP_STYLE: CSSProperties = {
  position: 'absolute', top: 4, left: 6, color: 'var(--text-sub)', fontSize: 9, fontWeight: 700,
};
const LABEL_STYLE: CSSProperties = {
  maxWidth: '100%', overflow: 'hidden', fontSize: 10, fontWeight: 650,
  textOverflow: 'ellipsis', whiteSpace: 'nowrap',
};

interface StageDefinition {
  phase: CanvasWorkflowPhase;
  label: string;
  icon: LucideIcon;
}

export const WORKFLOW_STAGES: readonly StageDefinition[] = [
  { phase: 'analysis', label: '需求分析', icon: ClipboardList },
  { phase: 'design', label: '需求设计', icon: FilePenLine },
  { phase: 'split', label: '任务拆分', icon: Blocks },
  { phase: 'development', label: '代码编写', icon: Code2 },
  { phase: 'verification', label: '测试', icon: FlaskConical },
  { phase: 'acceptance', label: '验收', icon: BadgeCheck },
] as const;

const TONE_WEIGHT: Record<StatusTone, number> = {
  red: 6,
  orange: 5,
  yellow: 4,
  purple: 3,
  gray: 2,
  green: 1,
};

export interface WorkflowStageSummary {
  phase: CanvasWorkflowPhase;
  label: string;
  icon: LucideIcon;
  count: number;
  completed: number;
  tone: StatusTone;
  statusText: string;
}

/** Aggregate repeated feature branches without turning the navigation control into graph facts. */
export function summarizeWorkflowStages(nodes: EntityFlowNode[]): WorkflowStageSummary[] {
  return WORKFLOW_STAGES.map((definition) => {
    const matching = nodes.filter((node) => node.data.phase === definition.phase);
    const tones = matching.map((node) => aggregatedTone(node.data.aggregatedStatus, node.data.status));
    const reviewStates = matching.map((node) => workflowStageReviewState(
      node.data.review ?? node.data.workflow?.review,
      node.data.status,
    ));
    const tone = tones.reduce<StatusTone>(
      (worst, candidate) => TONE_WEIGHT[candidate] > TONE_WEIGHT[worst] ? candidate : worst,
      matching.length > 0 ? 'green' : 'gray',
    );
    const completed = reviewStates.filter((candidate) => candidate === 'approved').length;
    const statusText = matching.length === 0
      ? '尚未生成'
      : matching.length === 1
        ? workflowStageReviewStateLabel(reviewStates[0])
        : `${completed}/${matching.length} 审核通过`;
    return { ...definition, count: matching.length, completed, tone, statusText };
  });
}

export function suggestedWorkflowPhase(summaries: WorkflowStageSummary[]): CanvasWorkflowPhase {
  const firstIncomplete = summaries.find((stage) => stage.count > 0 && stage.tone !== 'green');
  if (firstIncomplete) return firstIncomplete.phase;
  return [...summaries].reverse().find((stage) => stage.count > 0)?.phase ?? 'analysis';
}

interface WorkflowStageRailProps {
  summaries: WorkflowStageSummary[];
  activePhase: CanvasWorkflowPhase;
  onSelect: (phase: CanvasWorkflowPhase) => void;
}

export default function WorkflowStageRail({ summaries, activePhase, onSelect }: WorkflowStageRailProps) {
  return (
    <nav
      className="workflow-rail"
      style={RAIL_STYLE}
      aria-label="研发六阶段导航"
      data-testid="workflow-stage-rail"
    >
      <ol className="workflow-rail__list" style={LIST_STYLE}>
        {summaries.map((stage, index) => {
          const Icon = stage.icon;
          const selected = stage.phase === activePhase;
          return (
            <li className="workflow-rail__item" style={{ minWidth: 0 }} key={stage.phase}>
              <button
                type="button"
                role="button"
                className={`workflow-rail__button${selected ? ' is-active' : ''}`}
                data-testid={`workflow-stage-${stage.phase}`}
                data-tone={stage.tone}
                style={{
                  ...BUTTON_STYLE,
                  borderRight: index === summaries.length - 1 ? 0 : '1px solid var(--border)',
                  background: selected ? 'var(--primary-soft)' : 'transparent',
                  color: stage.count === 0 ? 'var(--text-faint)' : selected ? 'var(--text)' : 'var(--text-sub)',
                }}
                aria-current={selected ? 'step' : undefined}
                aria-label={`${index + 1}. ${stage.label}，${stage.statusText}`}
                title={`${stage.label} · ${stage.statusText}`}
                disabled={stage.count === 0}
                onClick={() => onSelect(stage.phase)}
              >
                <span className="workflow-rail__step num" style={STEP_STYLE}>{String(index + 1).padStart(2, '0')}</span>
                <Icon aria-hidden="true" size={15} />
                <span className="workflow-rail__label" style={LABEL_STYLE}>{stage.label}</span>
                <span
                  className="workflow-rail__state"
                  style={{ position: 'absolute', right: 7, bottom: 3, left: 7, height: 2, background: STATUS_COLORS[stage.tone] }}
                  aria-hidden="true"
                />
              </button>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
