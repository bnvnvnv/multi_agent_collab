/**
 * 人类可读短编号（UI 设计系统 §3.5）：REQ-12 / FEAT-3 / TASK-47 / ISS-9 / CR-5。
 * seq 由后端 migration 008 下发；无 seq 的实体（changeset/design 等）返回 null，不显示徽标。
 */

const REF_PREFIX: Record<string, string> = {
  requirement: 'REQ',
  feature: 'FEAT',
  task: 'TASK',
  issue: 'ISS',
  change_request: 'CR',
  changerequest: 'CR',
  changeset: 'CS',
};

export function entityRef(entityType: string | undefined | null, seq: number | undefined | null): string | null {
  if (seq == null) return null;
  const prefix = REF_PREFIX[(entityType ?? '').toLowerCase()];
  return prefix ? `${prefix}-${seq}` : null;
}

/** 搜索输入解析：'task-47' / 'REQ-12' → {entityType, seq}；不匹配返回 null */
export function parseRefQuery(input: string): { entityType: string; seq: number } | null {
  const m = /^(req|feat|task|iss|cr|cs)-?(\d+)$/i.exec(input.trim());
  if (!m) return null;
  const typeOf: Record<string, string> = {
    req: 'requirement', feat: 'feature', task: 'task', iss: 'issue', cr: 'change_request', cs: 'changeset',
  };
  return { entityType: typeOf[m[1].toLowerCase()], seq: Number(m[2]) };
}
