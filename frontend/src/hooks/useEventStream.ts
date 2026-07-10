/**
 * SSE 实时事件流 hook：
 * 1. POST /events/stream-token 换一次性 token → new EventSource 连接；
 * 2. 后端以"无名事件 + data 信封（含 eventType）"发送（events.controller deliver）——
 *    onmessage 只接收无名事件，这是双端契约：后端不得写 event: 字段，否则前端整层收不到（R2 P0-3）；
 *    onmessage 解析信封并分发：失效 canvas/timeline 查询、task 状态事件局部更新画布节点、
 *    agent.online/offline 维护在线列表、resync 全量重拉；
 * 3. 断线重连：指数退避（1s→30s 封顶），token 一次性所以每次重连重新换取，
 *    并通过 query 参数携带 Last-Event-ID 请求事件补偿。
 */
import { useEffect } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import * as api from '../api/client';
import type { CanvasData, RealtimeEvent } from '../api/types';
import { useCanvasStore } from '../state/canvas';
import { useSessionStore } from '../state/session';

/** 从后端解析后的 actor 身份对象提取展示名（永不展示裸 key） */
function actorName(actor: unknown): string | undefined {
  if (!actor) return undefined;
  if (typeof actor === 'string') return actor;
  if (typeof actor === 'object') {
    const a = actor as Record<string, unknown>;
    for (const k of ['displayName', 'agentName', 'accountName', 'name', 'apiKeyLabel']) {
      if (typeof a[k] === 'string' && a[k]) return a[k] as string;
    }
  }
  return undefined;
}

/** presence 事件（agent.online/offline）身份 → 展示名：payload 顶层 accountName/agentName */
function presenceName(e: RealtimeEvent): string | undefined {
  if (typeof e.accountName === 'string' && e.accountName) {
    return typeof e.agentName === 'string' && e.agentName ? `${e.accountName}/${e.agentName}` : e.accountName;
  }
  return undefined;
}

export function useEventStream(projectId: string | null | undefined): void {
  const queryClient = useQueryClient();
  const apiKey = useSessionStore((s) => s.apiKey);

  useEffect(() => {
    if (!apiKey || !projectId) {
      useCanvasStore.getState().setSseConnected(false);
      return;
    }
    let es: EventSource | null = null;
    let stopped = false;
    let retry = 0;
    let timer: number | undefined;
    let lastEventId = '';

    /** 事件分发：按事件类型做最小代价的缓存更新，避免全量重载画布 */
    const handleEvent = (e: RealtimeEvent) => {
      // 时间线：任何事件都可能追加时间线记录；驾驶舱统计与任务池同源刷新（长驻页禁全量轮询）
      queryClient.invalidateQueries({ queryKey: ['timeline'] });
      queryClient.invalidateQueries({ queryKey: ['project-stats'] });
      queryClient.invalidateQueries({ queryKey: ['work-queue'] });

      // presence 快照：连接建立时全量替换在线列表（消除"晚加入盲区"与断线期间漏掉的 offline）
      if (e.eventType === 'presence.snapshot') {
        const names = (e.agents ?? [])
          .map((a) => a.displayName || a.accountName || '')
          .filter((n): n is string => !!n);
        useCanvasStore.getState().setOnlineAgents(names);
        return;
      }

      // 在线 Agent 列表
      if (e.eventType === 'agent.online' || e.eventType === 'agent.offline') {
        const name = presenceName(e) ?? actorName(e.actor) ?? e.summary ?? '未知 Agent';
        if (e.eventType === 'agent.online') useCanvasStore.getState().agentOnline(name);
        else useCanvasStore.getState().agentOffline(name);
        return;
      }

      // 任务状态事件：拉取该任务最新状态，仅局部更新画布节点（不整图刷新）
      if (e.targetType === 'task' && e.targetId) {
        queryClient.invalidateQueries({ queryKey: ['entity', 'task', e.targetId] });
        api
          .getTask(e.targetId)
          .then((task) => {
            queryClient.setQueriesData<CanvasData>({ queryKey: ['canvas'] }, (old) =>
              old
                ? {
                    ...old,
                    nodes: old.nodes.map((n) =>
                      n.entityType === 'task' && n.entityId === task.id
                        ? { ...n, status: task.status }
                        : n,
                    ),
                  }
                : old,
            );
          })
          .catch(() => {
            // 局部更新失败兜底：整体失效画布查询
            queryClient.invalidateQueries({ queryKey: ['canvas'] });
          });
        // 结构性任务事件（新建/完成）可能新增节点/变更聚合状态
        if (e.eventType === 'task.created' || e.eventType === 'task.completed') {
          queryClient.invalidateQueries({ queryKey: ['canvas'] });
        }
        return;
      }

      // 其余对象事件：失效对应详情 + 画布（颜色/聚合状态由后端重新计算）。
      // 查询键用规范化类型（design_doc → design），与 DetailDrawer 的键保持一致
      if (e.targetType && e.targetId) {
        queryClient.invalidateQueries({ queryKey: ['entity', api.normalizeEntityType(e.targetType), e.targetId] });
      }
      if (e.eventType.startsWith('requirement.')) {
        queryClient.invalidateQueries({ queryKey: ['requirements'] });
      }
      queryClient.invalidateQueries({ queryKey: ['canvas'] });
    };

    const scheduleReconnect = () => {
      if (stopped) return;
      const delay = Math.min(30_000, 1000 * 2 ** retry); // 指数退避：1s,2s,4s…30s 封顶
      retry += 1;
      timer = window.setTimeout(connect, delay);
    };

    const connect = async () => {
      try {
        const { token } = await api.createStreamToken(projectId);
        if (stopped) return;
        es = new EventSource(api.eventStreamUrl(token, lastEventId || undefined));
        es.onopen = () => {
          retry = 0;
          useCanvasStore.getState().setSseConnected(true);
        };
        es.onmessage = (ev: MessageEvent<string>) => {
          if (ev.lastEventId) lastEventId = ev.lastEventId; // 记录用于断线补偿
          try {
            const parsed = JSON.parse(ev.data) as RealtimeEvent;
            if (parsed.eventType === 'resync') {
              // 超出服务端补发窗口：放弃补偿基点，全量重拉所有查询
              lastEventId = '';
              queryClient.invalidateQueries();
              return;
            }
            handleEvent(parsed);
          } catch {
            /* 心跳/非 JSON 数据忽略 */
          }
        };
        es.onerror = () => {
          // token 一次性、浏览器自动重连会 401，必须手动关闭后换新 token 重连
          useCanvasStore.getState().setSseConnected(false);
          es?.close();
          scheduleReconnect();
        };
      } catch {
        scheduleReconnect();
      }
    };

    connect();
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
      es?.close();
      useCanvasStore.getState().setSseConnected(false);
    };
  }, [apiKey, projectId, queryClient]);
}
