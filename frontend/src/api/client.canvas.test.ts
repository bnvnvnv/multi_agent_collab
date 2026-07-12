import { afterEach, describe, expect, it, vi } from 'vitest';
import { getCanvas } from './client';
import type { CanvasData } from './types';

const payload: CanvasData = {
  canvasViewId: 'view-a',
  layoutType: 'layered',
  projectionRevision: 12,
  pageInfo: { total: 305, returned: 300, hasMore: true, nextLimit: 305 },
  nodes: [],
  edges: [],
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('getCanvas', () => {
  it('serializes the bounded focus contract and forwards AbortSignal', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: payload }),
    } as Response);
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();

    await expect(getCanvas(
      '11111111-1111-4111-8111-111111111111',
      undefined,
      {
        nodeLimit: 300,
        focus: {
          entityType: 'requirement',
          entityId: '22222222-2222-4222-8222-222222222222',
        },
        signal: controller.signal,
      },
    )).resolves.toEqual(payload);

    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(
      '/api/v1/canvas?projectId=11111111-1111-4111-8111-111111111111'
      + '&nodeLimit=300'
      + '&focusEntityType=requirement'
      + '&focusEntityId=22222222-2222-4222-8222-222222222222',
    );
    expect(init.signal).toBe(controller.signal);
  });
});
