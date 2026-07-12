import { redactLogText } from './logger.js';

export const RUNTIME_WORKERS = ['event_delivery', 'test_environment', 'document_edit'] as const;
export type RuntimeWorkerName = typeof RUNTIME_WORKERS[number];
export type RuntimeWorkerState = 'registered' | 'starting' | 'running' | 'stopped' | 'failed' | 'disabled';

interface WorkerRecord {
  name: RuntimeWorkerName;
  required: boolean;
  state: RuntimeWorkerState;
  maxStalenessMs: number;
  reason: string | null;
  startedAt: number | null;
  stoppedAt: number | null;
  lastSuccessAt: number | null;
  lastErrorAt: number | null;
  lastError: string | null;
  successCount: number;
  errorCount: number;
}

export interface RuntimeWorkerSnapshot {
  name: RuntimeWorkerName;
  required: boolean;
  state: RuntimeWorkerState;
  maxStalenessMs: number;
  reason: string | null;
  startedAt: string | null;
  stoppedAt: string | null;
  lastSuccessAt: string | null;
  lastSuccessAgeMs: number | null;
  lastErrorAt: string | null;
  lastError: string | null;
  successCount: number;
  errorCount: number;
  ready: boolean;
}

const workers = new Map<RuntimeWorkerName, WorkerRecord>();

function positiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

function getRecord(name: RuntimeWorkerName): WorkerRecord {
  const record = workers.get(name);
  if (!record) throw new Error(`Runtime worker is not configured: ${name}`);
  return record;
}

export function configureRuntimeWorker(
  name: RuntimeWorkerName,
  options: { required: boolean; maxStalenessMs: number; reason?: string | null },
): void {
  workers.set(name, {
    name,
    required: options.required,
    state: 'registered',
    maxStalenessMs: positiveInteger(options.maxStalenessMs, 'maxStalenessMs'),
    reason: options.reason ?? null,
    startedAt: null,
    stoppedAt: null,
    lastSuccessAt: null,
    lastErrorAt: null,
    lastError: null,
    successCount: 0,
    errorCount: 0,
  });
}

export function disableRuntimeWorker(name: RuntimeWorkerName, reason: string): void {
  const record = getRecord(name);
  record.required = false;
  record.state = 'disabled';
  record.reason = reason;
  record.stoppedAt = Date.now();
}

export function recordRuntimeWorkerSuccess(name: RuntimeWorkerName, at = Date.now()): void {
  const record = workers.get(name);
  if (!record) return;
  record.lastSuccessAt = at;
  record.successCount += 1;
  if (record.state === 'failed') record.state = 'running';
}

export function recordRuntimeWorkerError(
  name: RuntimeWorkerName,
  error: unknown,
  options: { fatal?: boolean; at?: number } = {},
): void {
  const record = workers.get(name);
  if (!record) return;
  record.lastErrorAt = options.at ?? Date.now();
  record.lastError = redactLogText(error instanceof Error ? error.message : String(error));
  record.errorCount += 1;
  if (options.fatal) record.state = 'failed';
}

export async function startRuntimeWorker(
  name: RuntimeWorkerName,
  start: () => void | Promise<void>,
): Promise<void> {
  const record = getRecord(name);
  record.state = 'starting';
  record.startedAt = Date.now();
  record.stoppedAt = null;
  try {
    await start();
    if (record.lastSuccessAt === null) {
      throw new Error(`Runtime worker did not complete its initial cycle: ${name}`);
    }
    record.state = 'running';
  } catch (error) {
    recordRuntimeWorkerError(name, error, { fatal: true });
    throw error;
  }
}

export async function stopRuntimeWorker(
  name: RuntimeWorkerName,
  stop: () => void | Promise<void>,
): Promise<void> {
  const record = getRecord(name);
  try {
    await stop();
    record.state = 'stopped';
    record.stoppedAt = Date.now();
  } catch (error) {
    recordRuntimeWorkerError(name, error, { fatal: true });
    throw error;
  }
}

function toIso(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

export function getRuntimeWorkerSnapshots(now = Date.now()): RuntimeWorkerSnapshot[] {
  return RUNTIME_WORKERS.map((name) => {
    const record = workers.get(name);
    if (!record) {
      return {
        name,
        required: true,
        state: 'registered' as const,
        maxStalenessMs: 0,
        reason: 'not_configured',
        startedAt: null,
        stoppedAt: null,
        lastSuccessAt: null,
        lastSuccessAgeMs: null,
        lastErrorAt: null,
        lastError: null,
        successCount: 0,
        errorCount: 0,
        ready: false,
      };
    }
    const age = record.lastSuccessAt === null ? null : Math.max(0, now - record.lastSuccessAt);
    const ready = !record.required || (
      record.state === 'running'
      && age !== null
      && age <= record.maxStalenessMs
    );
    return {
      name: record.name,
      required: record.required,
      state: record.state,
      maxStalenessMs: record.maxStalenessMs,
      reason: record.reason,
      startedAt: toIso(record.startedAt),
      stoppedAt: toIso(record.stoppedAt),
      lastSuccessAt: toIso(record.lastSuccessAt),
      lastSuccessAgeMs: age,
      lastErrorAt: toIso(record.lastErrorAt),
      lastError: record.lastError,
      successCount: record.successCount,
      errorCount: record.errorCount,
      ready,
    };
  });
}

export function resetRuntimeWorkersForTests(): void {
  workers.clear();
}
