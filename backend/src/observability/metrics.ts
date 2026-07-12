import {
  Counter,
  Gauge,
  Histogram,
  Registry,
  collectDefaultMetrics,
} from 'prom-client';
import { getPool } from '../database/db.js';
import { appLogger } from './logger.js';
import { getRuntimeWorkerSnapshots, type RuntimeWorkerState } from './workers.js';
import type { HttpMetricObservation, HttpMetricRecorder } from './logger.js';

interface MetricsPool {
  totalCount: number;
  idleCount: number;
  waitingCount: number;
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export interface ObservabilityMetricsOptions {
  registry?: Registry;
  poolProvider?: () => MetricsPool;
  collectNodeMetrics?: boolean;
  lockTimeoutSeconds?: number;
}

const OUTBOX_STATES = ['pending', 'processing', 'published', 'dead_letter', 'failed'] as const;
const WEBHOOK_STATES = ['pending', 'delivering', 'retry', 'succeeded', 'dead_letter', 'cancelled'] as const;
const WORKER_STATES: RuntimeWorkerState[] = ['registered', 'starting', 'running', 'stopped', 'failed', 'disabled'];

function boundedState(value: unknown, allowed: readonly string[]): string {
  return typeof value === 'string' && allowed.includes(value) ? value : 'unknown';
}

function count(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function normalizedMethod(value: string): string {
  const method = value.toUpperCase();
  return ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'].includes(method) ? method : 'OTHER';
}

function normalizedErrorCode(value: string | null, status: number): string {
  if (value && /^[A-Z][A-Z0-9_]{0,63}$/.test(value)) return value;
  return status >= 400 && status <= 599 ? `HTTP_${status}` : 'UNKNOWN';
}

export class ObservabilityMetrics implements HttpMetricRecorder {
  readonly registry: Registry;
  private readonly poolProvider: () => MetricsPool;
  private readonly lockTimeoutSeconds: number;
  private readonly httpRequests: Counter<'method' | 'path' | 'status'>;
  private readonly httpDuration: Histogram<'method' | 'path' | 'status'>;
  private readonly httpErrors: Counter<'method' | 'path' | 'status' | 'code'>;
  private readonly pgPool: Gauge<'state'>;
  private readonly queueItems: Gauge<'queue' | 'state'>;
  private readonly presenceSessions: Gauge<'state'>;
  private readonly workerLeases: Gauge<'worker' | 'state'>;
  private readonly workerReady: Gauge<'worker'>;
  private readonly workerState: Gauge<'worker' | 'state'>;
  private readonly workerLastSuccess: Gauge<'worker'>;
  private readonly workerLastError: Gauge<'worker'>;
  private readonly workerCycles: Gauge<'worker' | 'result'>;
  private readonly collectionErrors: Counter<'collector'>;

  constructor(options: ObservabilityMetricsOptions = {}) {
    this.registry = options.registry ?? new Registry();
    this.poolProvider = options.poolProvider ?? getPool;
    this.lockTimeoutSeconds = Math.min(3_600, Math.max(5, options.lockTimeoutSeconds ?? 30));
    if (options.collectNodeMetrics ?? true) {
      collectDefaultMetrics({ register: this.registry, prefix: 'collab_node_' });
    }
    this.collectionErrors = new Counter({
      name: 'collab_metrics_collection_errors_total',
      help: 'Metrics collection errors by bounded collector name.',
      labelNames: ['collector'],
      registers: [this.registry],
    });
    this.httpRequests = new Counter({
      name: 'collab_http_requests_total',
      help: 'Completed HTTP requests by normalized route.',
      labelNames: ['method', 'path', 'status'],
      registers: [this.registry],
    });
    this.httpDuration = new Histogram({
      name: 'collab_http_request_duration_seconds',
      help: 'HTTP request duration by normalized route.',
      labelNames: ['method', 'path', 'status'],
      buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10],
      registers: [this.registry],
    });
    this.httpErrors = new Counter({
      name: 'collab_http_errors_total',
      help: 'HTTP error responses by bounded application error code.',
      labelNames: ['method', 'path', 'status', 'code'],
      registers: [this.registry],
    });

    const owner = this;
    this.pgPool = new Gauge({
      name: 'collab_pg_pool_connections',
      help: 'PostgreSQL pool counts by state.',
      labelNames: ['state'],
      registers: [this.registry],
      collect() { owner.collectPoolStats(this); },
    });
    this.queueItems = new Gauge({
      name: 'collab_queue_items',
      help: 'Outbox and webhook delivery rows by bounded queue state.',
      labelNames: ['queue', 'state'],
      registers: [this.registry],
      async collect() { await owner.collectQueueItems(this); },
    });
    this.presenceSessions = new Gauge({
      name: 'collab_presence_sessions',
      help: 'Presence leases by active or expired state.',
      labelNames: ['state'],
      registers: [this.registry],
      async collect() { await owner.collectPresence(this); },
    });
    this.workerLeases = new Gauge({
      name: 'collab_worker_leases',
      help: 'Database-backed event worker leases by active or stale state.',
      labelNames: ['worker', 'state'],
      registers: [this.registry],
      async collect() { await owner.collectWorkerLeases(this); },
    });
    this.workerReady = new Gauge({
      name: 'collab_runtime_worker_ready',
      help: 'Runtime worker readiness including last-success freshness.',
      labelNames: ['worker'],
      registers: [this.registry],
      collect() { owner.collectRuntimeWorkers(); },
    });
    this.workerState = new Gauge({
      name: 'collab_runtime_worker_state',
      help: 'Current runtime worker lifecycle state.',
      labelNames: ['worker', 'state'],
      registers: [this.registry],
    });
    this.workerLastSuccess = new Gauge({
      name: 'collab_runtime_worker_last_success_timestamp_seconds',
      help: 'Unix timestamp of the most recent successful worker cycle.',
      labelNames: ['worker'],
      registers: [this.registry],
    });
    this.workerLastError = new Gauge({
      name: 'collab_runtime_worker_last_error_timestamp_seconds',
      help: 'Unix timestamp of the most recent worker error.',
      labelNames: ['worker'],
      registers: [this.registry],
    });
    this.workerCycles = new Gauge({
      name: 'collab_runtime_worker_cycles',
      help: 'Observed runtime worker cycles by success or error result.',
      labelNames: ['worker', 'result'],
      registers: [this.registry],
    });
  }

  observeHttpRequest(observation: HttpMetricObservation): void {
    const method = normalizedMethod(observation.method);
    const status = String(Math.min(599, Math.max(100, Math.floor(observation.status))));
    const labels = { method, path: observation.path, status };
    this.httpRequests.inc(labels);
    this.httpDuration.observe(labels, Math.max(0, observation.durationSeconds));
    if (observation.status >= 400) {
      this.httpErrors.inc({ ...labels, code: normalizedErrorCode(observation.errorCode, observation.status) });
    }
  }

  private collectPoolStats(gauge: Gauge<'state'>): void {
    gauge.reset();
    try {
      const pool = this.poolProvider();
      gauge.set({ state: 'total' }, pool.totalCount);
      gauge.set({ state: 'idle' }, pool.idleCount);
      gauge.set({ state: 'waiting' }, pool.waitingCount);
    } catch (error) {
      gauge.set({ state: 'total' }, 0);
      gauge.set({ state: 'idle' }, 0);
      gauge.set({ state: 'waiting' }, 0);
      this.recordCollectionError('pg_pool', error);
    }
  }

  private async collectQueueItems(gauge: Gauge<'queue' | 'state'>): Promise<void> {
    gauge.reset();
    for (const state of OUTBOX_STATES) gauge.set({ queue: 'event_outbox', state }, 0);
    for (const state of WEBHOOK_STATES) gauge.set({ queue: 'webhook_delivery', state }, 0);
    try {
      const rows = (await this.poolProvider().query(
        `SELECT 'event_outbox' AS queue, status, count(*)::bigint AS count FROM event_outbox GROUP BY status
         UNION ALL
         SELECT 'webhook_delivery' AS queue, status, count(*)::bigint AS count FROM webhook_deliveries GROUP BY status`,
      )).rows;
      for (const row of rows) {
        const queue = row.queue === 'event_outbox' ? 'event_outbox' : 'webhook_delivery';
        const states = queue === 'event_outbox' ? OUTBOX_STATES : WEBHOOK_STATES;
        gauge.set({ queue, state: boundedState(row.status, states) }, count(row.count));
      }
    } catch (error) {
      this.recordCollectionError('queues', error);
    }
  }

  private async collectPresence(gauge: Gauge<'state'>): Promise<void> {
    gauge.reset();
    gauge.set({ state: 'active' }, 0);
    gauge.set({ state: 'expired' }, 0);
    try {
      const rows = (await this.poolProvider().query(
        `SELECT CASE WHEN expires_at > now() THEN 'active' ELSE 'expired' END AS state,
                count(*)::bigint AS count
           FROM presence_sessions GROUP BY 1`,
      )).rows;
      for (const row of rows) {
        gauge.set({ state: row.state === 'active' ? 'active' : 'expired' }, count(row.count));
      }
    } catch (error) {
      this.recordCollectionError('presence', error);
    }
  }

  private async collectWorkerLeases(gauge: Gauge<'worker' | 'state'>): Promise<void> {
    gauge.reset();
    for (const worker of ['event_outbox', 'webhook_delivery']) {
      gauge.set({ worker, state: 'active' }, 0);
      gauge.set({ worker, state: 'stale' }, 0);
    }
    try {
      const rows = (await this.poolProvider().query(
        `SELECT 'event_outbox' AS worker,
                CASE WHEN locked_at >= now() - make_interval(secs => $1) THEN 'active' ELSE 'stale' END AS state,
                count(*)::bigint AS count
           FROM event_outbox WHERE status = 'processing' GROUP BY 1, 2
         UNION ALL
         SELECT 'webhook_delivery' AS worker,
                CASE WHEN locked_at >= now() - make_interval(secs => $1) THEN 'active' ELSE 'stale' END AS state,
                count(*)::bigint AS count
           FROM webhook_deliveries WHERE status = 'delivering' GROUP BY 1, 2`,
        [this.lockTimeoutSeconds],
      )).rows;
      for (const row of rows) {
        const worker = row.worker === 'event_outbox' ? 'event_outbox' : 'webhook_delivery';
        gauge.set({ worker, state: row.state === 'active' ? 'active' : 'stale' }, count(row.count));
      }
    } catch (error) {
      this.recordCollectionError('leases', error);
    }
  }

  private collectRuntimeWorkers(): void {
    this.workerReady.reset();
    this.workerState.reset();
    this.workerLastSuccess.reset();
    this.workerLastError.reset();
    this.workerCycles.reset();
    for (const worker of getRuntimeWorkerSnapshots()) {
      this.workerReady.set({ worker: worker.name }, worker.ready ? 1 : 0);
      for (const state of WORKER_STATES) {
        this.workerState.set({ worker: worker.name, state }, state === worker.state ? 1 : 0);
      }
      this.workerLastSuccess.set(
        { worker: worker.name },
        worker.lastSuccessAt ? new Date(worker.lastSuccessAt).getTime() / 1_000 : 0,
      );
      this.workerLastError.set(
        { worker: worker.name },
        worker.lastErrorAt ? new Date(worker.lastErrorAt).getTime() / 1_000 : 0,
      );
      this.workerCycles.set({ worker: worker.name, result: 'success' }, worker.successCount);
      this.workerCycles.set({ worker: worker.name, result: 'error' }, worker.errorCount);
    }
  }

  private recordCollectionError(collector: string, error: unknown): void {
    this.collectionErrors.inc({ collector });
    appLogger.warn('metrics_collection_failed', { collector, error });
  }
}

export const defaultMetrics = new ObservabilityMetrics();
