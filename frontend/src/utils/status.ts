/**
 * 语义状态 → 六色 token / 中文文案 / 小人动画态 的统一映射。
 * 颜色映射只在前端完成（后端只下发语义状态枚举，禁止下发颜色字符串）。
 * 色值以 docs/spec/04_frontend/03_NODE_VISUAL_SPEC.md §2.1 设计 token 表为准。
 */

export type StatusTone = 'red' | 'yellow' | 'green' | 'gray' | 'orange' | 'purple';

/**
 * 六色状态色：唯一真源是 global.css 的 --c-* token（明暗双主题）。
 * 组件一律引用 var()（inline style 同样支持），杜绝 TS/CSS 双色板漂移（R2 P1 复发防线）。
 */
export const STATUS_COLORS: Record<StatusTone, string> = {
  red: 'var(--c-red)',
  yellow: 'var(--c-yellow)',
  green: 'var(--c-green)',
  gray: 'var(--c-gray)',
  orange: 'var(--c-orange)',
  purple: 'var(--c-purple)',
};

/** 状态文字色（加深/提亮档，随主题切换） */
export const STATUS_TEXT_COLORS: Record<StatusTone, string> = {
  red: 'var(--c-red-text)',
  yellow: 'var(--c-yellow-text)',
  green: 'var(--c-green-text)',
  gray: 'var(--c-gray-text)',
  orange: 'var(--c-orange-text)',
  purple: 'var(--c-purple-text)',
};

/** var() 不生效的场合（React Flow MiniMap 的 fill 属性）用计算样式解析实色 */
const TONE_FALLBACK: Record<StatusTone, string> = {
  red: '#E5484D', yellow: '#D9A514', green: '#3FA871',
  gray: '#8A94A6', orange: '#E8863A', purple: '#8B6FC9',
};
export function resolveToneColor(tone: StatusTone): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(`--c-${tone}`).trim();
  return v || TONE_FALLBACK[tone];
}

/* ------------------------------- 优先级 ------------------------------- */

/** 优先级 → P0-P3 徽标文案（替代 critical/high/medium/low 英文直出） */
const PRIORITY_LABELS: Record<string, string> = {
  critical: 'P0', high: 'P1', medium: 'P2', low: 'P3',
  p0: 'P0', p1: 'P1', p2: 'P2', p3: 'P3',
};
export function priorityLabel(priority: string | undefined | null): string | null {
  if (!priority) return null;
  return PRIORITY_LABELS[priority.toLowerCase()] ?? priority;
}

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
const ORANGE = new Set(['blocked', 'context_stale', 'conflict', 'lease_expired', 'stale_review']);

/** 灰色：草稿 / 归档 / 终止类 */
const GRAY = new Set([
  'available', 'draft', 'created', 'archived', 'deprecated', 'pending', 'superseded',
  'wont_fix', 'duplicate', 'invalid', 'skipped', 'offline',
]);

/** 黄色：各类进行中（含待评审） */
const YELLOW = new Set([
  'clarifying', 'submitted_for_review', 'ready_for_design', 'designing',
  'design_reviewing', 'task_splitting', 'ready_for_dev', 'developing',
  'verifying', 'ready', 'claimed', 'in_progress', 'changeset_submitted',
  'ci_running', 'code_reviewing', 'testing', 'reviewing', 'change_pending',
  'submitted', 'pending_review', 'commented', 'fixing', 'analyzing', 'implementing', 'active', 'online',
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

/**
 * 聚合档位 → 色调。后端上卷类别就是五色枚举 red/orange/yellow/gray/green
 * （backend graph/status-color.ts，优先级 红>橙>黄>灰>绿）——直接透传；
 * 未识别值回退到节点自身状态。R2 P0-4：此前前端只认 danger/conflict/… 词汇，聚合色永远失效。
 */
export function aggregatedTone(agg: string | undefined | null, fallback: string): StatusTone {
  switch ((agg ?? '').toLowerCase()) {
    case 'red': return 'red';
    case 'orange': return 'orange';
    case 'yellow': return 'yellow';
    case 'gray': return 'gray';
    case 'green': return 'green';
    default: return statusTone(fallback);
  }
}

/** 语义状态 → 中文文案（颜色不能是唯一信息，必须同时显示文本状态） */
const STATUS_LABELS: Record<string, string> = {
  available: '待领取', draft: '草稿', clarifying: '澄清中', submitted_for_review: '待评审',
  changes_requested: '需修改', ready_for_design: '待设计', designing: '设计中',
  design_reviewing: '设计评审中', design_approved: '设计已批准', task_splitting: '任务拆分中',
  ready_for_dev: '待开发', developing: '开发中', verifying: '验证中',
  done: '已完成', problem: '有问题', blocked: '被阻塞', archived: '已归档',
  deprecated: '已废弃', ready: '就绪', claimed: '已认领', in_progress: '进行中',
  changeset_submitted: '已提交变更', ci_running: 'CI 运行中', code_reviewing: '代码编写审核中',
  testing: '测试中', test_failed: '测试失败', review_failed: '评审未通过',
  passed: '已通过', context_stale: '上下文过期', approved: '已批准', frozen: '已冻结',
  reviewing: '评审中', change_pending: '变更待处理', created: '已创建', submitted: '已提交',
  ci_failed: 'CI 失败', ci_passed: 'CI 通过', superseded: '已被取代', pending: '待处理',
  commented: '已评论', rejected: '已拒绝', open: '未解决', fixing: '修复中',
  resolved: '已解决', verified: '已验证', closed: '已关闭', wont_fix: '不修复',
  duplicate: '重复', invalid: '无效', failed: '失败', skipped: '已跳过',
  analyzing: '分析中', accepted: '已接受', implementing: '实施中', implemented: '已实施',
  conflict: '冲突', danger: '异常', cross_requirement: '跨需求', active: '活跃',
  lease_expired: '租约过期', stale_review: '批准已失效', approval_unknown: '批准有效性未知',
  pending_review: '待审核', online: '在线', offline: '离线',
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

/* ----------------------------- 冲突类型中文 ----------------------------- */

/** 冲突类型 → 中文（08_CONFLICT_DETECTION 分类；治理页与驾驶舱共用） */
const CONFLICT_TYPE_LABELS: Record<string, string> = {
  same_api_modify: '同接口并行修改',
  same_table_modify: '同数据表并行修改',
  same_class_modify: '同类/共享代码修改',
  same_page_modify: '同页面并行修改',
  migration_conflict: '迁移顺序冲突',
  broad_path_overlap: '目录范围重叠',
  out_of_scope: '超出任务声明范围',
  contract_changed: '契约已变更',
  dependency_not_done: '依赖未完成',
};

export function conflictTypeLabel(conflictType: string | undefined | null): string {
  const t = (conflictType ?? '').toLowerCase();
  return CONFLICT_TYPE_LABELS[t] ?? (conflictType || '冲突');
}

/* --------------------------- 时间线事件类型中文映射 --------------------------- */

/** eventType → 中文文案（时间线展示；未收录的类型按 "对象中文名 + 动作" 兜底） */
const EVENT_TYPE_LABELS: Record<string, string> = {
  'requirement.created': '需求已创建', 'requirement.updated': '需求已更新',
  'requirement.submitted_for_review': '需求提交评审', 'requirement.approved': '需求评审通过',
  'requirement.deleted': '需求已删除',
  'feature.created': '功能点已创建', 'feature.updated': '功能点已更新',
  'design.created': '设计已创建', 'design.updated': '设计已更新',
  'design.submitted_for_review': '设计提交评审', 'design.approved': '设计评审通过',
  'design.frozen': '设计已冻结',
  'task.created': '任务已创建', 'task.updated': '任务已更新',
  'task.submitted_for_review': '历史任务契约提交评审', 'task.approved': '开发任务已就绪',
  'task.claimed': '任务已认领', 'task.started': '任务开始开发',
  'task.released': '任务已释放', 'task.reopened': '任务已重开',
  'task.blocked': '任务被阻塞', 'task.unblocked': '任务解除阻塞',
  'task.completed': '任务已完成', 'task.lease_expired': '任务租约过期',
  'task.context_stale': '任务上下文过期', 'task.context_refreshed': '任务上下文已刷新',
  'task.status_recomputed': '任务状态重算',
  'changeset.submitted': '变更集已提交', 'changeset.superseded': '变更集被取代',
  'test_case.created': '测试用例已创建',
  'test_run.submitted': '测试执行已提交', 'test_run.passed': '测试通过', 'test_run.failed': '测试失败',
  'review.submitted': '评审已提交', 'review.approved': '评审通过',
  'review.changes_requested': '评审打回', 'review.commented': '评审已评论',
  'issue.created': '问题已创建', 'issue.resolved': '问题已解决',
  'issue.verified': '问题验证通过', 'issue.verify_failed': '问题验证未通过',
  'issue.reopened': '问题已重开', 'issue.closed': '问题已关闭',
  'conflict.detected': '检测到冲突', 'conflict.resolved': '冲突已解决',
  'change_request.created': '变更请求已创建', 'change_request.accepted': '变更请求已接受',
  'change_request.rejected': '变更请求已拒绝', 'change_request.implemented': '变更请求已实施',
  'contract.frozen': '契约已冻结', 'contract.created': '契约已创建',
  'agent.online': 'Agent 上线', 'agent.offline': 'Agent 下线',
  'project.created': '项目已创建', 'project.settings_updated': '项目设置更新',
  'requirement.reopened': '需求已重开', 'feature.reopened': '功能点已重开',
  'work.claimed': '领取工作', 'work.released': '释放工作占用',
  'issue.updated': '问题已更新',
};

/** 常见对象前缀中文名（兜底拼装用） */
const EVENT_PREFIX_LABELS: Record<string, string> = {
  requirement: '需求', feature: '功能点', design: '设计', design_doc: '设计',
  task: '任务', changeset: '变更集', test_case: '测试用例', test_run: '测试执行',
  review: '评审', issue: '问题', conflict: '冲突', contract: '契约',
  change_request: '变更请求', agent: 'Agent', project: '项目',
};

/** 时间线事件类型 → 中文（收录表优先，否则用 前缀中文.动作 兜底，最后原样返回） */
export function eventTypeLabel(eventType: string | undefined | null): string {
  const t = (eventType ?? '').toLowerCase();
  if (!t) return '事件';
  if (EVENT_TYPE_LABELS[t]) return EVENT_TYPE_LABELS[t];
  const dot = t.indexOf('.');
  if (dot > 0) {
    const prefix = EVENT_PREFIX_LABELS[t.slice(0, dot)];
    if (prefix) return `${prefix}·${t.slice(dot + 1)}`;
  }
  return eventType ?? '事件';
}
