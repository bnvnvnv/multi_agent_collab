import { afterEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import { createInvalidationScheduler } from './invalidationScheduler';

afterEach(() => vi.useRealTimers());

describe('createInvalidationScheduler', () => {
  it('在一个窗口内合并相同 query key', async () => {
    vi.useFakeTimers();
    const queryClient = new QueryClient();
    const invalidate = vi.spyOn(queryClient, 'invalidateQueries');
    const scheduler = createInvalidationScheduler(queryClient, 250);
    scheduler.schedule(['canvas', 'project-a']);
    scheduler.schedule(['canvas', 'project-a']);
    scheduler.schedule(['timeline']);
    expect(invalidate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250);
    expect(invalidate).toHaveBeenCalledTimes(2);
    scheduler.cancel();
  });
});
