import { beforeEach, describe, expect, it } from 'vitest';
import {
  configureRuntimeWorker,
  disableRuntimeWorker,
  getRuntimeWorkerSnapshots,
  recordRuntimeWorkerError,
  recordRuntimeWorkerSuccess,
  resetRuntimeWorkersForTests,
  startRuntimeWorker,
  stopRuntimeWorker,
} from './workers.js';

describe('runtime worker registry', () => {
  beforeEach(() => resetRuntimeWorkersForTests());

  it('does not mark a worker ready until its startup action completes a real successful cycle', async () => {
    configureRuntimeWorker('event_delivery', { required: true, maxStalenessMs: 1_000 });

    await expect(startRuntimeWorker('event_delivery', async () => undefined))
      .rejects.toThrow('did not complete its initial cycle');
    expect(getRuntimeWorkerSnapshots().find((worker) => worker.name === 'event_delivery')?.state).toBe('failed');

    configureRuntimeWorker('event_delivery', { required: true, maxStalenessMs: 1_000 });
    await startRuntimeWorker('event_delivery', async () => {
      recordRuntimeWorkerSuccess('event_delivery', 1_000);
    });
    const running = getRuntimeWorkerSnapshots(1_500).find((worker) => worker.name === 'event_delivery');
    expect(running).toMatchObject({ state: 'running', ready: true, lastSuccessAgeMs: 500, successCount: 1 });
  });

  it('becomes unready when the last successful cycle is stale while preserving nonfatal errors', async () => {
    configureRuntimeWorker('document_edit', { required: true, maxStalenessMs: 1_000 });
    await startRuntimeWorker('document_edit', async () => recordRuntimeWorkerSuccess('document_edit', 2_000));
    recordRuntimeWorkerError('document_edit', new Error('temporary credential=do-not-log'), { at: 2_100 });

    const stale = getRuntimeWorkerSnapshots(3_001).find((worker) => worker.name === 'document_edit');
    expect(stale).toMatchObject({ state: 'running', ready: false, errorCount: 1 });
    expect(stale?.lastError).not.toContain('do-not-log');
  });

  it('treats an explicitly disabled optional worker as ready and records stop state', async () => {
    configureRuntimeWorker('test_environment', {
      required: false,
      maxStalenessMs: 10_000,
      reason: 'provider_not_configured',
    });
    disableRuntimeWorker('test_environment', 'provider_not_configured');
    expect(getRuntimeWorkerSnapshots().find((worker) => worker.name === 'test_environment'))
      .toMatchObject({ state: 'disabled', ready: true, required: false });

    configureRuntimeWorker('event_delivery', { required: true, maxStalenessMs: 10_000 });
    await startRuntimeWorker('event_delivery', async () => recordRuntimeWorkerSuccess('event_delivery'));
    await stopRuntimeWorker('event_delivery', async () => undefined);
    expect(getRuntimeWorkerSnapshots().find((worker) => worker.name === 'event_delivery'))
      .toMatchObject({ state: 'stopped', ready: false });
  });
});
