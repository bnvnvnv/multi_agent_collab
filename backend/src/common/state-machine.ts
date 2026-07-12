import { Errors } from './errors.js';

/**
 * 状态机引擎（真源：docs/spec/02_architecture/04_STATUS_MACHINES.md v0.2，
 * 命令与前置条件对照 docs/spec/03_backend/07_STATE_TRANSITION_RULES.md §14 转移总表）。
 *
 * 每个对象类型定义 { 当前状态: { 命令: 目标状态 } } 转移表；
 * assertTransition 返回目标状态，非法转移抛 INVALID_STATE（消息含当前状态与允许的命令）。
 */
export type StateObjectType =
  | 'requirement'
  | 'feature'
  | 'design_doc'
  | 'contract'
  | 'task'
  | 'issue'
  | 'change_request';

/**
 * 特殊目标状态：恢复 previous_status。
 * blocked / context_stale / problem 解除时由调用方读取 previous_status 恢复
 * （tasks 表有 previous_status 列；requirement/feature 的 problem 恢复走服务端重算）。
 */
export const RESTORE_PREVIOUS = '@previous';

type TransitionTable = Record<string, Record<string, string>>;

/** 给一组活跃状态批量加上"中断"命令（block / mark_problem / mark_context_stale）。 */
function withInterrupts(
  table: TransitionTable,
  activeStates: string[],
  interrupts: Record<string, string>,
): TransitionTable {
  for (const state of activeStates) {
    table[state] = { ...(table[state] ?? {}), ...interrupts };
  }
  return table;
}

/** 需求活跃状态（04_STATUS_MACHINES §1 脚注）。 */
const REQUIREMENT_ACTIVE = [
  'draft', 'clarifying', 'submitted_for_review', 'changes_requested',
  'ready_for_design', 'designing', 'ready_for_dev', 'developing', 'verifying',
];

const requirementTable: TransitionTable = withInterrupts(
  {
    draft: { clarify: 'clarifying', submit_review: 'submitted_for_review', archive: 'archived' },
    clarifying: { clarify_done: 'draft', submit_review: 'submitted_for_review' },
    submitted_for_review: { approve: 'ready_for_design', request_changes: 'changes_requested' },
    changes_requested: { revise: 'draft', submit_review: 'submitted_for_review' },
    ready_for_design: { start_design: 'designing' },
    designing: { designs_frozen: 'ready_for_dev' },
    ready_for_dev: { start_dev: 'developing' },
    developing: { all_verifying: 'verifying' },
    verifying: { complete: 'done' },
    // reopen（UI 设计系统 §9.5，D2 可重做）：落点 ready_for_dev 与上游推导自洽
    //（designs 已定稿 + 任务存在 → ready_for_dev），后续任务事件重算不会打架
    done: { archive: 'archived', reopen: 'ready_for_dev' },
    problem: { resolve_problem: RESTORE_PREVIOUS },
    blocked: { unblock: RESTORE_PREVIOUS },
    archived: {},
  },
  REQUIREMENT_ACTIVE,
  { block: 'blocked', mark_problem: 'problem' },
);

/** 功能点活跃状态（04_STATUS_MACHINES §2 脚注）。 */
const FEATURE_ACTIVE = [
  'draft', 'ready_for_design', 'designing', 'design_reviewing',
  'design_approved', 'task_splitting', 'developing', 'verifying',
];

const featureTable: TransitionTable = withInterrupts(
  {
    draft: { accept_for_design: 'ready_for_design' },
    ready_for_design: { start_design: 'designing' },
    designing: { submit_design_review: 'design_reviewing' },
    design_reviewing: { design_approve: 'design_approved', design_reject: 'designing' },
    design_approved: { start_splitting: 'task_splitting' },
    task_splitting: { start_dev: 'developing' },
    developing: { all_passed: 'verifying' },
    verifying: { accept: 'done' },
    // reopen（§9.5）：回到 task_splitting 等待补拆/重开任务，与 recompute 的
    // "设计全通过 + 已有任务 → task_splitting" 行一致
    done: { reopen: 'task_splitting' },
    problem: { resolve_problem: RESTORE_PREVIOUS },
    blocked: { unblock: RESTORE_PREVIOUS },
    deprecated: {},
  },
  // deprecate 可从任意状态触发（需求变更/人工废弃）
  [...FEATURE_ACTIVE, 'done', 'problem', 'blocked'],
  { deprecate: 'deprecated' },
);
withInterrupts(featureTable, FEATURE_ACTIVE, { block: 'blocked', mark_problem: 'problem' });

const designDocTable: TransitionTable = {
  draft: { submit_review: 'submitted_for_review' },
  submitted_for_review: { approve: 'approved', request_changes: 'changes_requested' },
  changes_requested: { revise: 'draft', submit_review: 'submitted_for_review' },
  approved: { freeze: 'frozen' },
  frozen: { request_change: 'change_pending', deprecate: 'deprecated' },
  change_pending: { submit_review: 'submitted_for_review' },
  deprecated: {},
};

const contractTable: TransitionTable = {
  draft: { submit_review: 'reviewing' },
  reviewing: { approve: 'approved', request_changes: 'changes_requested' },
  changes_requested: { revise: 'draft', submit_review: 'reviewing' },
  approved: { freeze: 'frozen' },
  frozen: { request_change: 'change_pending', deprecate: 'deprecated' },
  change_pending: { submit_review: 'reviewing' },
  deprecated: {},
};

/** 任务活跃状态（04_STATUS_MACHINES §5 脚注）：blocked/context_stale 可从这些状态进入。 */
export const TASK_ACTIVE_STATES = [
  'draft', 'submitted_for_review', 'changes_requested', 'ready', 'claimed', 'in_progress',
  'changeset_submitted', 'ci_running', 'code_reviewing', 'testing', 'test_failed', 'review_failed',
];

const taskTable: TransitionTable = withInterrupts(
  {
    draft: { submit_review: 'submitted_for_review' },
    submitted_for_review: { approve: 'ready', request_changes: 'changes_requested' },
    changes_requested: { revise: 'draft', submit_review: 'submitted_for_review' },
    ready: { claim: 'claimed' },
    claimed: { start: 'in_progress', release: 'ready' },
    in_progress: { submit_changeset: 'changeset_submitted', release: 'ready' },
    changeset_submitted: { ci_start: 'ci_running' },
    ci_running: { ci_passed: 'code_reviewing', ci_failed: 'in_progress' },
    code_reviewing: { test_fail: 'test_failed', review_fail: 'review_failed', pass: 'passed' },
    testing: { test_fail: 'test_failed', review_fail: 'review_failed', pass: 'passed' },
    test_failed: { resume: 'in_progress' },
    review_failed: { resume: 'in_progress' },
    passed: { complete: 'done' },
    done: { reopen: 'ready' },
    blocked: { unblock: RESTORE_PREVIOUS },
    context_stale: { refresh_context: RESTORE_PREVIOUS },
  },
  TASK_ACTIVE_STATES,
  { block: 'blocked', mark_context_stale: 'context_stale' },
);

/** Issue 状态机（04_STATUS_MACHINES §9）；resolve 允许 open/fixing 直达 resolved（07 §11）。 */
const issueTable: TransitionTable = {
  open: { start_fixing: 'fixing', resolve: 'resolved', wont_fix: 'wont_fix', duplicate: 'duplicate', invalid: 'invalid' },
  fixing: { resolve: 'resolved', wont_fix: 'wont_fix', duplicate: 'duplicate', invalid: 'invalid' },
  resolved: { verify_pass: 'verified', verify_fail: 'open' },
  verified: { close: 'closed' },
  closed: {},
  wont_fix: {},
  duplicate: {},
  invalid: {},
};

/** 变更请求状态机（04_STATUS_MACHINES §10 / 07 §14.8）；implement 同步完成，一步到 implemented。 */
const changeRequestTable: TransitionTable = {
  created: { analyze: 'analyzing', reject: 'rejected' },
  analyzing: { accept: 'accepted', reject: 'rejected' },
  accepted: { implement: 'implemented' },
  implemented: { close: 'closed' },
  rejected: {},
  closed: {},
};

const MACHINES: Record<StateObjectType, TransitionTable> = {
  requirement: requirementTable,
  feature: featureTable,
  design_doc: designDocTable,
  contract: contractTable,
  task: taskTable,
  issue: issueTable,
  change_request: changeRequestTable,
};

/** 查询某状态下允许的全部命令。 */
export function allowedCommands(objectType: StateObjectType, from: string): string[] {
  return Object.keys(MACHINES[objectType][from] ?? {});
}

/**
 * 校验并执行状态转移：合法则返回目标状态（可能是 RESTORE_PREVIOUS，由调用方恢复
 * previous_status）；非法抛 INVALID_STATE，消息含当前状态与允许的命令。
 */
export function assertTransition(objectType: StateObjectType, from: string, command: string): string {
  const target = MACHINES[objectType][from]?.[command];
  if (!target) {
    const allowed = allowedCommands(objectType, from);
    throw Errors.invalidState(
      `${objectType} 当前状态为 ${from}，不允许执行 ${command}${allowed.length ? `；允许的命令：${allowed.join(', ')}` : '（终态）'}`,
      { objectType, currentStatus: from, command, allowedCommands: allowed },
    );
  }
  return target;
}
