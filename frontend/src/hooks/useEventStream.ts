/**
 * SSE 实时事件流 hook：
 * 1. POST /events/stream-token 换一次性 token → new EventSource 连接；
 * 2. 后端以"无名事件 + data 信封（含 eventType）"发送（events.controller deliver）——
 *    onmessage 只接收无名事件，这是双端契约：后端不得写 event: 字段，否则前端整层收不到（R2 P0-3）；
 *    onmessage 交给强类型 reducer：坐标/版本/锁/Presence 直接投影，结构变化批量失效；
 * 3. 断线重连：指数退避（1s→30s 封顶），token 一次性所以每次重连重新换取，
 *    并通过 query 参数携带 Last-Event-ID 请求事件补偿。
 */
import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import * as api from '../api/client';
import type { RealtimeEvent } from '../api/types';
import { createInvalidationScheduler } from '../realtime/invalidationScheduler';
import {
  applyDocumentEditorsSnapshot,
  reduceRealtimeEvent,
  scheduleProjectResync,
} from '../realtime/reduceRealtimeEvent';
import { useRealtimeStore } from '../state/realtime';
import { useSessionStore } from '../state/session';

export function useEventStream(projectId: string | null | undefined): void {
  const queryClient = useQueryClient();
  const authenticated = useSessionStore((s) => s.authenticated);

  useEffect(() => {
    if (!authenticated || !projectId) {
      useRealtimeStore.getState().resetProject(null);
      return;
    }
    useRealtimeStore.getState().resetProject(projectId);
    const scheduler = createInvalidationScheduler(queryClient);
    let es: EventSource | null = null;
    let stopped = false;
    let retry = 0;
    let timer: number | undefined;
    let lastEventId = '';
    let projectResync: Promise<void> | null = null;

    const refreshDocumentEditors = async () => {
      try {
        const snapshot = await api.getDocumentEditSessions(projectId);
        if (!stopped) applyDocumentEditorsSnapshot(snapshot.editors);
      } catch {
        // Project refetches remain authoritative; editor presence will retry on reconnect.
      }
    };

    const scheduleReconnect = () => {
      if (stopped || timer !== undefined) return;
      const delay = Math.min(30_000, 1000 * 2 ** retry); // 指数退避：1s,2s,4s…30s 封顶
      retry += 1;
      timer = window.setTimeout(() => {
        timer = undefined;
        void connect();
      }, delay);
    };

    const resyncProject = (reconnect: boolean) => {
      scheduleProjectResync(scheduler, projectId);
      if (projectResync) return;
      if (reconnect) {
        lastEventId = '';
        useRealtimeStore.getState().setConnected(false);
        es?.close();
        es = null;
      }
      projectResync = Promise.all([scheduler.flush(), refreshDocumentEditors()])
        .then(() => {
          useRealtimeStore.getState().completeProjectResync(projectId);
          if (!stopped && reconnect) scheduleReconnect();
        })
        .finally(() => {
          projectResync = null;
        });
    };

    const connect = async () => {
      try {
        const { token } = await api.createStreamToken(projectId);
        if (stopped) return;
        es = new EventSource(api.eventStreamUrl(token, lastEventId || undefined));
        es.onopen = () => {
          retry = 0;
          useRealtimeStore.getState().setConnected(true);
          void refreshDocumentEditors();
        };
        es.onmessage = (ev: MessageEvent<string>) => {
          if (ev.lastEventId) lastEventId = ev.lastEventId; // 记录用于断线补偿
          try {
            const parsed = JSON.parse(ev.data) as RealtimeEvent;
            if (parsed.eventType === 'resync') {
              lastEventId = '';
              resyncProject(true);
              return;
            }
            const result = reduceRealtimeEvent(queryClient, scheduler, projectId, parsed);
            if (result.resyncRequired) resyncProject(true);
          } catch {
            /* 心跳/非 JSON 数据忽略 */
          }
        };
        es.onerror = () => {
          // token 一次性、浏览器自动重连会 401，必须手动关闭后换新 token 重连
          useRealtimeStore.getState().setConnected(false);
          es?.close();
          scheduleReconnect();
        };
      } catch {
        scheduleReconnect();
      }
    };

    void refreshDocumentEditors();
    void connect();
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
      scheduler.cancel();
      es?.close();
      useRealtimeStore.getState().setConnected(false);
    };
  }, [authenticated, projectId, queryClient]);
}
