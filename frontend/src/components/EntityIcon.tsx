/**
 * 实体线性图标（UI 设计系统 §3.4）：lucide 统一 20px 网格 1.5px 描边，全面替代 emoji。
 * Q 版小人保留为唯一插画记忆点，只出现在"Agent 在场"处（AgentAvatar）。
 */
import type { LucideIcon, LucideProps } from 'lucide-react';
import {
  Box,
  CircleAlert,
  ClipboardList,
  Eye,
  FileCheck,
  Flag,
  FlaskConical,
  GitCommitHorizontal,
  GitPullRequest,
  Lightbulb,
  Package,
  PenTool,
  Puzzle,
  SquareCheck,
  Zap,
} from 'lucide-react';

const ENTITY_ICONS: Record<string, LucideIcon> = {
  requirement: Flag,
  requirement_analysis_phase: ClipboardList,
  requirement_design_phase: PenTool,
  task_split_phase: Puzzle,
  repository: Package,
  feature: Puzzle,
  design_doc: PenTool,
  design: PenTool,
  designdoc: PenTool,
  contract: FileCheck,
  task: SquareCheck,
  development_phase: GitCommitHorizontal,
  changeset: GitCommitHorizontal,
  change_set: GitCommitHorizontal,
  test_case: ClipboardList,
  testcase: ClipboardList,
  test_run: FlaskConical,
  testrun: FlaskConical,
  verification_phase: FlaskConical,
  review: Eye,
  acceptance_phase: FileCheck,
  issue: CircleAlert,
  conflict: Zap,
  change_request: GitPullRequest,
  changerequest: GitPullRequest,
  decision: Lightbulb,
};

export interface EntityIconProps extends LucideProps {
  entityType: string;
}

export default function EntityIcon({ entityType, ...props }: EntityIconProps) {
  const IconComp = ENTITY_ICONS[(entityType ?? '').toLowerCase()] ?? Box;
  return <IconComp strokeWidth={1.75} aria-hidden="true" {...props} />;
}
