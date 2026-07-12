import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QueryClient } from '@tanstack/react-query';
import type { CanvasData, DocumentEditSession, RealtimeEvent } from '../api/types';
import { useRealtimeStore } from '../state/realtime';
import { useSessionStore } from '../state/session';
import { applyDocumentEditorsSnapshot, reduceRealtimeEvent } from './reduceRealtimeEvent';

function scheduler() {
  return {
    schedule: vi.fn((_queryKey: readonly unknown[]) => undefined),
    flush: vi.fn(async () => undefined),
    cancel: vi.fn(),
  };
}

function canvas(): CanvasData {
  return {
    canvasViewId: 'view-a',
    layoutType: 'layered',
    projectionRevision: 1,
    pageInfo: { total: 1, returned: 1, hasMore: false, nextLimit: null },
    nodes: [{
      id: 'node-a', entityType: 'task', entityId: 'task-a', label: 'A', status: 'ready', position: { x: 1, y: 2 },
    }],
    edges: [],
  };
}

beforeEach(() => {
  useRealtimeStore.setState({
    projectId: null,
    connected: false,
    onlineParticipants: {},
    documentEditors: {},
    lastSequenceByProject: {},
    resyncRequiredByProject: {},
  });
  useSessionStore.setState({
    account: { id: 'account-a', displayName: 'Alice', currentApiKeyId: 'key-a' },
    authenticated: true,
    authChecked: true,
    projectId: 'project-a',
  });
});

describe('reduceRealtimeEvent', () => {
  it('直接投影节点坐标，并按 project sequence 丢弃重复事件', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(['canvas', 'project-a', null], canvas());
    const invalidations = scheduler();
    const event: RealtimeEvent = {
      eventType: 'canvas.node.moved', projectId: 'project-a', sequence: '10', schemaVersion: 1,
      canvasId: 'view-a', nodeId: 'node-a', position: { x: 40, y: 60 },
    };
    expect(reduceRealtimeEvent(queryClient, invalidations, 'project-a', event).accepted).toBe(true);
    expect(queryClient.getQueryData<CanvasData>(['canvas', 'project-a', null])?.nodes[0].position).toEqual({ x: 40, y: 60 });

    const duplicate = { ...event, position: { x: 99, y: 99 } };
    expect(reduceRealtimeEvent(queryClient, invalidations, 'project-a', duplicate).accepted).toBe(false);
    expect(queryClient.getQueryData<CanvasData>(['canvas', 'project-a', null])?.nodes[0].position).toEqual({ x: 40, y: 60 });
    expect(invalidations.schedule).not.toHaveBeenCalled();
  });

  it('检测 sequence gap、触发项目 resync 信号并推进水位', async () => {
    const queryClient = new QueryClient();
    const invalidations = scheduler();
    expect(reduceRealtimeEvent(queryClient, invalidations, 'project-a', {
      eventType: 'task.updated', projectId: 'project-a', sequence: '40', schemaVersion: 1,
      targetType: 'task', targetId: 'task-a', version: 2,
    }).accepted).toBe(true);

    const gap = reduceRealtimeEvent(queryClient, invalidations, 'project-a', {
      eventType: 'task.updated', projectId: 'project-a', sequence: '43', schemaVersion: 1,
      targetType: 'task', targetId: 'task-a', version: 3,
    });
    expect(gap).toEqual({
      accepted: false,
      resyncRequired: true,
      sequenceGap: { expected: '41', received: '43' },
    });
    expect(useRealtimeStore.getState().lastSequenceByProject['project-a']).toBe('43');
    expect(useRealtimeStore.getState().resyncRequiredByProject['project-a']).toBe(true);
    expect(invalidations.schedule).toHaveBeenCalledWith(['canvas', 'project-a']);
    expect(invalidations.schedule).toHaveBeenCalledWith(['planning', 'tasks', 'project-a']);
    expect(invalidations.schedule).toHaveBeenCalledWith(['feature-stage-review']);

    expect(reduceRealtimeEvent(queryClient, invalidations, 'project-a', {
      eventType: 'task.updated', projectId: 'project-a', sequence: '44', schemaVersion: 1,
      targetType: 'task', targetId: 'task-a', version: 4,
    })).toEqual({ accepted: false, resyncRequired: true });
    expect(useRealtimeStore.getState().lastSequenceByProject['project-a']).toBe('44');

    await invalidations.flush();
    useRealtimeStore.getState().completeProjectResync('project-a');
    expect(reduceRealtimeEvent(queryClient, invalidations, 'project-a', {
      eventType: 'task.updated', projectId: 'project-a', sequence: '45', schemaVersion: 1,
      targetType: 'task', targetId: 'task-a', version: 5,
    }).accepted).toBe(true);
  });

  it('直接更新实体版本/状态，再定向批量失效聚合查询', () => {
    const queryClient = new QueryClient();
    queryClient.setQueryData(['entity', 'task', 'task-a'], { id: 'task-a', version: 1, status: 'ready' });
    queryClient.setQueryData(['canvas', 'project-a', null], canvas());
    const invalidations = scheduler();
    const result = reduceRealtimeEvent(queryClient, invalidations, 'project-a', {
      eventType: 'task.updated', projectId: 'project-a', sequence: '11', schemaVersion: 1,
      targetType: 'task', targetId: 'task-a', version: 2, toStatus: 'in_progress',
    });
    expect(result.accepted).toBe(true);
    expect(queryClient.getQueryData(['entity', 'task', 'task-a'])).toMatchObject({ version: 2, status: 'in_progress' });
    expect(queryClient.getQueryData<CanvasData>(['canvas', 'project-a', null])?.nodes[0].status).toBe('in_progress');
    expect(invalidations.schedule).toHaveBeenCalledWith(['work-queue', 'project-a']);
    expect(invalidations.schedule).toHaveBeenCalledWith(['canvas', 'project-a']);
    expect(invalidations.schedule).toHaveBeenCalledWith(['planning', 'tasks', 'project-a']);
  });

  it('定向刷新协作者正在使用的编排阶段查询', () => {
    const queryClient = new QueryClient();
    const invalidations = scheduler();
    const events: RealtimeEvent[] = [
      { eventType: 'feature.created', targetType: 'feature', targetId: 'feature-a', sequence: '30' },
      { eventType: 'design_doc.updated', targetType: 'design_doc', targetId: 'design-a', sequence: '31' },
      { eventType: 'contract.frozen', targetType: 'contract', targetId: 'contract-a', sequence: '32' },
      { eventType: 'task.created', targetType: 'task', targetId: 'task-a', sequence: '33' },
    ];

    for (const event of events) {
      expect(reduceRealtimeEvent(queryClient, invalidations, 'project-a', {
        ...event,
        projectId: 'project-a',
        schemaVersion: 1,
      }).accepted).toBe(true);
    }

    expect(invalidations.schedule).toHaveBeenCalledWith(['planning', 'features', 'project-a']);
    expect(invalidations.schedule).toHaveBeenCalledWith(['planning', 'designs', 'project-a']);
    expect(invalidations.schedule).toHaveBeenCalledWith(['planning', 'contracts', 'project-a']);
    expect(invalidations.schedule).toHaveBeenCalledWith(['planning', 'tasks', 'project-a']);
  });

  it('隔离跨项目事件并对未知 schema 触发 resync', () => {
    const queryClient = new QueryClient();
    const invalidations = scheduler();
    expect(reduceRealtimeEvent(queryClient, invalidations, 'project-a', {
      eventType: 'task.updated', projectId: 'project-b', sequence: '1', schemaVersion: 1,
    }).accepted).toBe(false);
    expect(reduceRealtimeEvent(queryClient, invalidations, 'project-a', {
      eventType: 'task.updated', projectId: 'project-a', sequence: '1', schemaVersion: 99,
    })).toEqual({ accepted: false, resyncRequired: true });
  });

  it('Presence 快照和上线/下线事件不触发业务查询刷新', () => {
    const queryClient = new QueryClient();
    const invalidations = scheduler();
    reduceRealtimeEvent(queryClient, invalidations, 'project-a', {
      eventType: 'presence.snapshot', projectId: 'project-a',
      agents: [{ accountId: 'a', accountName: 'Alice', displayName: 'Alice' }],
    });
    expect(Object.keys(useRealtimeStore.getState().onlineParticipants)).toEqual(['Alice']);
    reduceRealtimeEvent(queryClient, invalidations, 'project-a', {
      eventType: 'agent.online', projectId: 'project-a', sequence: '20', schemaVersion: 1,
      accountName: 'Bob', agentName: 'dev',
    });
    expect(useRealtimeStore.getState().onlineParticipants['Bob/dev']).toBeTruthy();
    reduceRealtimeEvent(queryClient, invalidations, 'project-a', {
      eventType: 'agent.offline', projectId: 'project-a', sequence: '21', schemaVersion: 1,
      accountName: 'Bob', agentName: 'dev',
    });
    expect(useRealtimeStore.getState().onlineParticipants['Bob/dev']).toBeUndefined();
    expect(invalidations.schedule).not.toHaveBeenCalled();
  });

  it('Presence 用 identityKey 区分同名身份，下线只移除目标身份', () => {
    const queryClient = new QueryClient();
    const invalidations = scheduler();
    const snapshot = {
      eventType: 'presence.snapshot',
      projectId: 'project-a',
      agents: [
        { accountName: 'Alice', displayName: 'Alice', identityKey: 'identity-one', apiKeyId: 'key-one' },
        { accountName: 'Alice', displayName: 'Alice', identityKey: 'identity-two', apiKeyId: 'key-two' },
      ],
    } as unknown as RealtimeEvent;
    reduceRealtimeEvent(queryClient, invalidations, 'project-a', snapshot);
    expect(Object.keys(useRealtimeStore.getState().onlineParticipants)).toEqual(['Alice', 'Alice (2)']);

    reduceRealtimeEvent(queryClient, invalidations, 'project-a', {
      eventType: 'agent.offline', projectId: 'project-a', sequence: '1', schemaVersion: 1,
      accountName: 'Alice', identityKey: 'identity-one',
    } as unknown as RealtimeEvent);
    const remaining = Object.values(useRealtimeStore.getState().onlineParticipants);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].identityKey).toBe('identity-two');
  });

  it('按文档分组整体替换软锁快照并标记当前编辑身份', () => {
    const editors: DocumentEditSession[] = [
      {
        editorSessionId: 'session-a', documentType: 'requirement', documentId: 'req-a',
        editor: { accountId: 'account-a', accountName: 'Alice', apiKeyId: 'key-a', agentId: null, agentName: null },
        acquiredAt: '2026-01-01T00:00:00Z', heartbeatAt: '2026-01-01T00:00:00Z', expiresAt: '2030-01-01T00:00:00Z',
      },
      {
        editorSessionId: 'session-b', documentType: 'requirement', documentId: 'req-a',
        editor: { accountId: 'account-b', accountName: 'Bob', apiKeyId: 'key-b', agentId: null, agentName: null },
        acquiredAt: '2026-01-01T00:00:00Z', heartbeatAt: '2026-01-01T00:00:00Z', expiresAt: '2030-01-01T00:00:00Z',
      },
    ];
    applyDocumentEditorsSnapshot(editors);
    const current = useRealtimeStore.getState().documentEditors['requirement:req-a'];
    expect(current).toHaveLength(2);
    expect(current.find((editor) => editor.accountId === 'account-a')?.isMe).toBe(true);
    expect(current.find((editor) => editor.accountId === 'account-b')?.displayName).toBe('Bob');

    applyDocumentEditorsSnapshot([]);
    expect(useRealtimeStore.getState().documentEditors).toEqual({});
  });
});
