import { afterEach, describe, expect, it, vi } from 'vitest';
import { searchEntities } from './client';
import type { SearchResponse } from './types';

function response(body: SearchResponse): Response {
  return {
    ok: true,
    status: 200,
    json: async () => body,
  } as Response;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('searchEntities', () => {
  it('serializes the typed search contract and forwards AbortSignal', async () => {
    const payload: SearchResponse = { items: [], nextCursor: null };
    const fetchMock = vi.fn().mockResolvedValue(response(payload));
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();

    await expect(searchEntities({
      projectId: '11111111-1111-4111-8111-111111111111',
      q: '支付 retry',
      types: ['requirement', 'task'],
      limit: 8,
      cursor: 'cursor-token',
    }, controller.signal)).resolves.toEqual(payload);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/api/v1/search?');
    expect(url).toContain('q=%E6%94%AF%E4%BB%98+retry');
    expect(url).toContain('types=requirement%2Ctask');
    expect(url).toContain('limit=8');
    expect(url).toContain('cursor=cursor-token');
    expect(init.signal).toBe(controller.signal);
  });

  it('does not retry an aborted stale request while a newer request succeeds', async () => {
    const fresh: SearchResponse = {
      items: [{
        entityType: 'task',
        entityId: '22222222-2222-4222-8222-222222222222',
        projectId: '11111111-1111-4111-8111-111111111111',
        seq: 7,
        title: 'fresh result',
        summary: null,
        status: 'ready',
      }],
      nextCursor: null,
    };
    const fetchMock = vi.fn((url: string, init: RequestInit) => {
      if (url.includes('q=old')) {
        return new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted stale search')), { once: true });
        });
      }
      return Promise.resolve(response(fresh));
    });
    vi.stubGlobal('fetch', fetchMock);

    const staleController = new AbortController();
    const stale = searchEntities({
      projectId: '11111111-1111-4111-8111-111111111111',
      q: 'old',
    }, staleController.signal);
    const current = searchEntities({
      projectId: '11111111-1111-4111-8111-111111111111',
      q: 'fresh',
    });
    staleController.abort();

    await expect(stale).rejects.toThrow('aborted stale search');
    await expect(current).resolves.toEqual(fresh);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
