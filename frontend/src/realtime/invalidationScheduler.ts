import type { QueryClient, QueryKey } from '@tanstack/react-query';

export interface InvalidationScheduler {
  schedule: (queryKey: QueryKey) => void;
  flush: () => Promise<void>;
  cancel: () => void;
}

export function createInvalidationScheduler(
  queryClient: QueryClient,
  delayMs = 250,
): InvalidationScheduler {
  const pending = new Map<string, QueryKey>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const flush = async () => {
    if (timer !== undefined) globalThis.clearTimeout(timer);
    timer = undefined;
    const keys = [...pending.values()];
    pending.clear();
    await Promise.all(keys.map((queryKey) => queryClient.invalidateQueries({ queryKey })));
  };

  return {
    schedule(queryKey) {
      pending.set(JSON.stringify(queryKey), queryKey);
      if (timer === undefined) timer = globalThis.setTimeout(() => void flush(), delayMs);
    },
    flush,
    cancel() {
      if (timer !== undefined) globalThis.clearTimeout(timer);
      timer = undefined;
      pending.clear();
    },
  };
}
