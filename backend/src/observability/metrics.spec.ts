import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp, registerErrorHandler } from '../app.js';
import { parseConfig } from '../config.js';
import { ObservabilityMetrics } from './metrics.js';
import {
  configureRuntimeWorker,
  recordRuntimeWorkerSuccess,
  resetRuntimeWorkersForTests,
  startRuntimeWorker,
} from './workers.js';

function fakePool() {
  return {
    totalCount: 4,
    idleCount: 2,
    waitingCount: 1,
    async query(text: string) {
      if (text.includes("'event_outbox' AS queue")) {
        return { rows: [
          { queue: 'event_outbox', status: 'pending', count: '3' },
          { queue: 'webhook_delivery', status: 'retry', count: '2' },
        ] };
      }
      if (text.includes('FROM presence_sessions')) return { rows: [{ state: 'active', count: '5' }] };
      if (text.includes("'event_outbox' AS worker")) {
        return { rows: [{ worker: 'event_outbox', state: 'stale', count: '1' }] };
      }
      return { rows: [] };
    },
  };
}

describe('Prometheus observability', () => {
  beforeEach(() => resetRuntimeWorkersForTests());

  it('exports bounded HTTP, Node, PG, queue, presence, lease, and worker metrics', async () => {
    configureRuntimeWorker('event_delivery', { required: true, maxStalenessMs: 30_000 });
    await startRuntimeWorker('event_delivery', async () => recordRuntimeWorkerSuccess('event_delivery'));
    const metrics = new ObservabilityMetrics({ poolProvider: fakePool });
    metrics.observeHttpRequest({
      method: 'GET',
      path: '/api/v1/tasks/:taskId',
      status: 404,
      durationSeconds: 0.025,
      errorCode: 'TASK_NOT_FOUND',
    });

    const output = await metrics.registry.metrics();
    expect(output).toContain('collab_node_process_cpu_user_seconds_total');
    expect(output).toContain('collab_http_requests_total{method="GET",path="/api/v1/tasks/:taskId",status="404"} 1');
    expect(output).toContain('collab_http_errors_total{method="GET",path="/api/v1/tasks/:taskId",status="404",code="TASK_NOT_FOUND"} 1');
    expect(output).toContain('collab_pg_pool_connections{state="total"} 4');
    expect(output).toContain('collab_queue_items{queue="event_outbox",state="pending"} 3');
    expect(output).toContain('collab_queue_items{queue="webhook_delivery",state="retry"} 2');
    expect(output).toContain('collab_presence_sessions{state="active"} 5');
    expect(output).toContain('collab_worker_leases{worker="event_outbox",state="stale"} 1');
    expect(output).toContain('collab_runtime_worker_ready{worker="event_delivery"} 1');
  });

  it('serves metrics directly outside the public response envelope', async () => {
    const metrics = new ObservabilityMetrics({ poolProvider: fakePool, collectNodeMetrics: false });
    const app = createApp(parseConfig({ NODE_ENV: 'test', LOG_REQUESTS: 'false' }), { metrics });
    registerErrorHandler(app);

    const response = await request(app).get('/internal/metrics').expect(200);
    expect(response.headers['content-type']).toContain('text/plain');
    expect(response.text).toContain('# HELP collab_http_requests_total');
    expect(response.text.trimStart().startsWith('{')).toBe(false);
    expect(response.text).not.toContain('{"success":');
    expect(response.headers['x-request-id']).toBeUndefined();

    await request(app).get('/not-a-public-api').expect(404);
    const output = await metrics.registry.metrics();
    expect(output).toContain(
      'collab_http_errors_total{method="GET",path="/unmatched",status="404",code="NOT_FOUND"} 1',
    );
  });
});
