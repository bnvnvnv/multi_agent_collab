/**
 * 状态 → 颜色类别映射与聚合上卷。
 *
 * 真源：docs/spec/02_architecture/04_STATUS_MACHINES.md §11 逐状态颜色映射表；
 * 聚合优先级：docs/spec/04_frontend/03_NODE_VISUAL_SPEC.md §8（红 > 橙 > 黄 > 灰 > 绿）。
 *
 * 说明：04 号表中的"蓝色（评审/等待类）"在 03_NODE_VISUAL_SPEC v0.3 的六色体系中
 * 归入黄色（"各类进行中……含待评审"），且不参与上卷优先级排序，故此处统一映射为 yellow。
 * 后端只下发语义类别（red/orange/yellow/gray/green），不下发颜色字符串（hex）。
 */

export type ColorCategory = 'red' | 'orange' | 'yellow' | 'gray' | 'green';

/** 上卷优先级：红 > 橙 > 黄 > 灰 > 绿（03_NODE_VISUAL_SPEC §8）。 */
const PRIORITY: Record<ColorCategory, number> = { red: 5, orange: 4, yellow: 3, gray: 2, green: 1 };

/** 各对象逐状态颜色（04_STATUS_MACHINES §11；蓝→黄，见文件头说明）。 */
const STATUS_COLOR: Record<string, Record<string, ColorCategory>> = {
  requirement: {
    draft: 'gray', ready_for_design: 'gray', ready_for_dev: 'gray', archived: 'gray',
    clarifying: 'yellow', submitted_for_review: 'yellow',
    designing: 'yellow', developing: 'yellow', verifying: 'yellow',
    done: 'green',
    changes_requested: 'red', problem: 'red',
    blocked: 'orange',
  },
  feature: {
    draft: 'gray', ready_for_design: 'gray', deprecated: 'gray',
    design_reviewing: 'yellow',
    designing: 'yellow', task_splitting: 'yellow', developing: 'yellow', verifying: 'yellow',
    design_approved: 'green', done: 'green',
    problem: 'red',
    blocked: 'orange',
  },
  design_doc: {
    draft: 'gray', deprecated: 'gray',
    submitted_for_review: 'yellow',
    approved: 'green', frozen: 'green',
    changes_requested: 'red',
    change_pending: 'orange',
  },
  contract: {
    draft: 'gray', deprecated: 'gray',
    reviewing: 'yellow',
    approved: 'green', frozen: 'green',
    changes_requested: 'red',
    change_pending: 'orange',
  },
  task: {
    draft: 'gray', ready: 'gray',
    submitted_for_review: 'yellow', claimed: 'yellow', changeset_submitted: 'yellow', code_reviewing: 'yellow',
    in_progress: 'yellow', ci_running: 'yellow', testing: 'yellow',
    passed: 'green', done: 'green',
    changes_requested: 'red', test_failed: 'red', review_failed: 'red',
    blocked: 'orange', context_stale: 'orange',
  },
  changeset: {
    created: 'gray', superseded: 'gray',
    submitted: 'yellow', code_reviewing: 'yellow', ci_running: 'yellow',
    ci_passed: 'green', approved: 'green',
    ci_failed: 'red', changes_requested: 'red',
  },
  test_run: { skipped: 'gray', passed: 'green', failed: 'red', blocked: 'orange' },
  review: { commented: 'yellow', approved: 'green', changes_requested: 'red', rejected: 'red' },
  issue: {
    wont_fix: 'gray', duplicate: 'gray', invalid: 'gray',
    resolved: 'yellow', fixing: 'yellow',
    verified: 'green', closed: 'green',
    open: 'red',
  },
  change_request: {
    created: 'gray', rejected: 'gray',
    analyzing: 'yellow', implementing: 'yellow',
    accepted: 'green', implemented: 'green', closed: 'green',
  },
};

/** 单对象状态颜色；未知状态兜底 gray（表要求"不得有状态无颜色"，兜底仅防御未来枚举）。 */
export function statusColor(entityType: string, status: string): ColorCategory {
  return STATUS_COLOR[entityType]?.[status] ?? 'gray';
}

/** 按 红>橙>黄>灰>绿 上卷取最高优先级；空集合返回 gray。 */
export function rollupColors(colors: ColorCategory[]): ColorCategory {
  let best: ColorCategory = 'gray';
  let bestPriority = 0;
  for (const c of colors) {
    if (PRIORITY[c] > bestPriority) {
      best = c;
      bestPriority = PRIORITY[c];
    }
  }
  return colors.length ? best : 'gray';
}
