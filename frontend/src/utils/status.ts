/**
 * 语义状态 → 六色 token / 中文文案 / 小人动画态 的统一映射。
 * 颜色映射只在前端完成（后端只下发语义状态枚举，禁止下发颜色字符串）。
 * 色值以 docs/spec/04_frontend/03_NODE_VISUAL_SPEC.md §2.1 设计 token 表为准。
 */

export type StatusTone = 'red' | 'yellow' | 'green' | 'gray' | 'orange' | 'purple';

/** 六色状态 token（03_NODE_VISUAL_SPEC §2.1） */
export const STATUS_COLORS: Record<StatusTone, string> = {
  red: '#F0564A', // 失败 / 问题
  yellow: '#F5B940', // 进行中
  green: '#4CAF7D', // 完成 / 通过
  gray: '#9AA3AF', // 草稿
  orange: '#F08A3C', // 冲突 / 阻塞 / 过期
  purple: '#8B6FC9', // 跨需求引用
};

/** 绿色：完成 / 通过 / 冻结类 */
const GREEN = new Set([
  'done', 'approved', 'frozen', 'passed', 'ci_passed', 'design_approved',
  'verified', 'resolved', 'closed', 'implemented', 'accepted',
]);

/** 红色：失败 / 问题 / 需修改类（未关闭 Issue 也是红） */
const RED = new Set([
  'test_failed', 'review_failed', 'changes_requested', 'problem',
  'failed', 'ci_failed', 'rejected', 'open',
]);

/** 橙色：冲突 / 阻塞 / 上下文过期 */
const ORANGE = new Set(['blocked', 'context_stale', 'conflict', 'lease_expired']);

/** 灰色：草稿 / 归档 / 终止类 */
const GRAY = new Set([
  'draft', 'created', 'archived', 'deprecated', 'pending', 'superseded',
  'wont_fix', 'duplicate', 'invalid', 'skipped', 'offline',
]);

/** 黄色：各类进行中（含待评审） */
const YELLOW = new Set([
  'clarifying', 'submitted_for_review', 'ready_for_design', 'designing',
  'design_reviewing', 'task_splitting', 'ready_for_dev', 'developing',
  'verifying', 'ready', 'claimed', 'in_progress', 'changeset_submitted',
  'ci_running', 'code_reviewing', 'testing', 'reviewing', 'change_pending',
  'submitted', 'commented', 'fixing', 'analyzing', 'implementing', 'active', 'online',
]);

/** 紫色：跨需求引用标记（不参与聚合） */
const PURPLE = new Set(['cross_requirement', 'shared']);

/** 语义状态 → 色调档位；未知状态兜底为灰色 */
export function statusTone(status: string | undefined | null): StatusTone {
  const s = (status ?? '').toLowerCase();
  if (GREEN.has(s)) return 'green';
  if (RED.has(s)) return 'red';
  if (ORANGE.has(s)) return 'orange';
  if (PURPLE.has(s)) return 'purple';
  if (YELLOW.has(s)) return 'yellow';
  if (GRAY.has(s)) return 'gray';
  return 'gray';
}

/** 聚合档位（后端上卷结果 danger/conflict/in_progress/draft/done）→ 色调 */
export function aggregatedTone(agg: string | undefined | null, fallback: string): StatusTone {
  switch ((agg ?? '').toLowerCase()) {
    case 'danger': return 'red';
    case 'conflict': return 'orange';
    case 'in_progress': return 'yellow';
    case 'draft': return 'gray';
    case 'done': return 'green';
    default: return statusTone(fallback);
  }
}

/** 语义状态 → 中文文案（颜色不能是唯一信息，必须同时显示文本状态） */
const STATUS_LABELS: Record<string, string> = {
  draft: '草稿', clarifying: '澄清中', submitted_for_review: '待评审',
  changes_requested: '需修改', ready_for_design: '待设计', designing: '设计中',
  design_reviewing: '设计评审中', design_approved: '设计已批准', task_splitting: '任务拆分中',
  ready_for_dev: '待开发', developing: '开发中', verifying: '验证中',
  done: '已完成', problem: '有问题', blocked: '被阻塞', archived: '已归档',
  deprecated: '已废弃', ready: '就绪', claimed: '已认领', in_progress: '进行中',
  changeset_submitted: '已提交变更', ci_running: 'CI 运行中', code_reviewing: '代码评审中',
  testing: '测试中', test_failed: '测试失败', review_failed: '评审未通过',
  passed: '已通过', context_stale: '上下文过期', approved: '已批准', frozen: '已冻结',
  reviewing: '评审中', change_pending: '变更待处理', created: '已创建', submitted: '已提交',
  ci_failed: 'CI 失败', ci_passed: 'CI 通过', superseded: '已被取代', pending: '待处理',
  commented: '已评论', rejected: '已拒绝', open: '未解决', fixing: '修复中',
  resolved: '已解决', verified: '已验证', closed: '已关闭', wont_fix: '不修复',
  duplicate: '重复', invalid: '无效', failed: '失败', skipped: '已跳过',
  analyzing: '分析中', accepted: '已接受', implementing: '实施中', implemented: '已实施',
  conflict: '冲突', danger: '异常', cross_requirement: '跨需求', active: '活跃',
  lease_expired: '租约过期', online: '在线', offline: '离线',
};

export function statusLabel(status: string | undefined | null): string {
  const s = (status ?? '').toLowerCase();
  return STATUS_LABELS[s] ?? (status || '未知');
}

/** Q 版小人四态 */
export type AvatarState = 'idle' | 'busy' | 'error' | 'celebrate';

/** busy：正在干活的状态（in_progress / testing / code_reviewing 及同类进行中动作） */
const BUSY = new Set([
  'in_progress', 'testing', 'code_reviewing', 'developing', 'designing',
  'verifying', 'ci_running', 'changeset_submitted', 'fixing', 'implementing',
  'analyzing', 'task_splitting', 'reviewing', 'design_reviewing',
]);

/** error：失败 / 问题态 */
const ERROR = new Set(['test_failed', 'review_failed', 'problem', 'failed', 'ci_failed']);

/**
 * 节点语义状态 → 小人动画态（celebrate 由节点在"变绿瞬间"临时触发，不在此映射）。
 */
export function avatarStateFor(status: string | undefined | null): AvatarState {
  const s = (status ?? '').toLowerCase();
  if (BUSY.has(s)) return 'busy';
  if (ERROR.has(s)) return 'error';
  return 'idle';
}
