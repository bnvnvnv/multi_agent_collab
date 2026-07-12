import type { QueryClient } from '@tanstack/react-query';
import type { CanvasData, DocumentEditSession, RealtimeEvent } from '../api/types';
import { useRealtimeStore, type DocumentEditorEntry, type OnlineParticipant } from '../state/realtime';
import { useSessionStore } from '../state/session';
import type { InvalidationScheduler } from './invalidationScheduler';

const SUPPORTED_SCHEMA_VERSION = 1;

type PresenceEvent = RealtimeEvent & {
  apiKeyId?: string;
  identityKey?: string;
  connectionCount?: number;
};

function normalizeEntityType(value: string): string {
  if (value === 'design_doc') return 'design';
  if (value === 'change_set') return 'changeset';
  return value;
}

function actorDisplayName(event: RealtimeEvent): string | undefined {
  if (event.accountName) return event.agentName ? `${event.accountName}/${event.agentName}` : event.accountName;
  if (typeof event.actor === 'string') return event.actor;
  if (event.actor && typeof event.actor === 'object') {
    const actor = event.actor as Record<string, unknown>;
    const account = typeof actor.accountName === 'string' ? actor.accountName : undefined;
    const agent = typeof actor.agentName === 'string' ? actor.agentName : undefined;
    if (account) return agent ? `${account}/${agent}` : account;
    for (const key of ['displayName', 'name', 'apiKeyLabel']) {
      if (typeof actor[key] === 'string' && actor[key]) return actor[key] as string;
    }
  }
  return event.summary;
}

function participantFromEvent(event: RealtimeEvent): OnlineParticipant {
  const presence = event as PresenceEvent;
  return {
    accountId: event.accountId,
    accountName: event.accountName,
    apiKeyId: presence.apiKeyId,
    agentId: event.agentId,
    agentName: event.agentName,
    identityKey: presence.identityKey,
    displayName: actorDisplayName(event) ?? '未知协作者',
    seenAt: event.occurredAt ?? event.at ?? new Date().toISOString(),
    connectionCount: presence.connectionCount,
  };
}

function patchCanvasNode(queryClient: QueryClient, projectId: string, event: RealtimeEvent): void {
  queryClient.setQueriesData<CanvasData>({ queryKey: ['canvas', projectId] }, (old) => {
    if (!old || (event.canvasId && old.canvasViewId !== event.canvasId)) return old;
    const position = event.position;
    const status = event.toStatus ?? event.status;
    let changed = false;
    const nodes = old.nodes.map((node) => {
      const matches = event.nodeId
        ? node.id === event.nodeId
        : node.entityType === event.targetType && node.entityId === event.targetId;
      if (!matches) return node;
      changed = true;
      return {
        ...node,
        ...(position ? { position } : {}),
        ...(status ? { status } : {}),
      };
    });
    return changed ? { ...old, nodes } : old;
  });
}

function patchEntityDetail(queryClient: QueryClient, event: RealtimeEvent): void {
  if (!event.targetType || !event.targetId) return;
  const status = event.toStatus ?? event.status;
  const version = typeof event.version === 'number' ? event.version : undefined;
  if (!status && version === undefined) return;
  queryClient.setQueryData<Record<string, unknown>>(
    ['entity', normalizeEntityType(event.targetType), event.targetId],
    (old) => old ? { ...old, ...(status ? { status } : {}), ...(version !== undefined ? { version } : {}) } : old,
  );
}

export function applyDocumentEditorsSnapshot(editors: DocumentEditSession[]): void {
  const currentAccount = useSessionStore.getState().account;
  const mapped = editors.flatMap((session): DocumentEditorEntry[] => {
    if (
      !session
      || typeof session.editorSessionId !== 'string'
      || typeof session.documentType !== 'string'
      || typeof session.documentId !== 'string'
      || typeof session.expiresAt !== 'string'
      || !session.editor
      || typeof session.editor.accountId !== 'string'
    ) return [];
    const displayName = session.editor.agentName
      ? `${session.editor.accountName}/${session.editor.agentName}`
      : session.editor.accountName;
    return [{
      editorSessionId: session.editorSessionId,
      documentType: session.documentType,
      documentId: session.documentId,
      accountId: session.editor.accountId,
      accountName: session.editor.accountName,
      apiKeyId: session.editor.apiKeyId,
      agentId: session.editor.agentId,
      agentName: session.editor.agentName,
      displayName,
      expiresAt: session.expiresAt,
      isMe: currentAccount?.id === session.editor.accountId
        && (!currentAccount.currentApiKeyId || currentAccount.currentApiKeyId === session.editor.apiKeyId),
    }];
  });
  useRealtimeStore.getState().replaceDocumentEditors(mapped);
}

function scheduleBusinessRefresh(
  scheduler: InvalidationScheduler,
  projectId: string,
  event: RealtimeEvent,
): void {
  const targetType = normalizeEntityType(event.targetType ?? '');
  scheduler.schedule(['timeline']);
  scheduler.schedule(['project-stats', projectId]);
  scheduler.schedule(['canvas', projectId]);
  // 任一研发事实变化都可能让已批准阶段的 evidence hash 或前序批准链失效。
  scheduler.schedule(['feature-stage-review']);
  if (targetType === 'task' || event.eventType.startsWith('task.')) {
    scheduler.schedule(['work-queue', projectId]);
    scheduler.schedule(['tasks', projectId]);
    scheduler.schedule(['planning', 'tasks', projectId]);
  }
  if (targetType === 'requirement' || event.eventType.startsWith('requirement.')) {
    scheduler.schedule(['requirements', projectId]);
  }
  if (targetType === 'feature' || event.eventType.startsWith('feature.')) {
    scheduler.schedule(['features', projectId]);
    scheduler.schedule(['planning', 'features', projectId]);
  }
  if (targetType === 'design' || event.eventType.startsWith('design_doc.')) {
    scheduler.schedule(['planning', 'designs', projectId]);
  }
  if (targetType === 'contract' || event.eventType.startsWith('contract.')) {
    scheduler.schedule(['planning', 'contracts', projectId]);
  }
  if (targetType === 'issue' || event.eventType.startsWith('issue.')) {
    scheduler.schedule(['issues', projectId]);
  }
  if (targetType === 'change_request' || event.eventType.startsWith('change_request.')) {
    scheduler.schedule(['change-requests', projectId]);
  }
}

export interface RealtimeReductionResult {
  accepted: boolean;
  resyncRequired?: boolean;
  sequenceGap?: { expected: string; received: string };
}

export function reduceRealtimeEvent(
  queryClient: QueryClient,
  scheduler: InvalidationScheduler,
  currentProjectId: string,
  event: RealtimeEvent,
): RealtimeReductionResult {
  if (event.projectId && event.projectId !== currentProjectId) return { accepted: false };
  if (event.schemaVersion !== undefined && event.schemaVersion !== SUPPORTED_SCHEMA_VERSION) {
    scheduleProjectResync(scheduler, currentProjectId);
    return { accepted: false, resyncRequired: true };
  }
  if (event.sequence !== undefined) {
    const sequence = useRealtimeStore.getState().recordSequence(currentProjectId, String(event.sequence));
    if (sequence.status === 'duplicate') return { accepted: false };
    if (sequence.status === 'invalid') {
      scheduleProjectResync(scheduler, currentProjectId);
      return { accepted: false, resyncRequired: true };
    }
    if (sequence.status === 'gap') {
      scheduleProjectResync(scheduler, currentProjectId);
      return {
        accepted: false,
        resyncRequired: true,
        sequenceGap: { expected: sequence.expected!, received: sequence.received },
      };
    }
    if (useRealtimeStore.getState().resyncRequiredByProject[currentProjectId]) {
      return { accepted: false, resyncRequired: true };
    }
  }

  if (event.eventType === 'presence.snapshot') {
    const now = new Date().toISOString();
    useRealtimeStore.getState().replaceParticipants(
      (event.agents ?? []).flatMap((agent) => {
        const presence = agent as typeof agent & {
          apiKeyId?: string;
          agentId?: string | null;
          identityKey?: string;
          connectionCount?: number;
          seenAt?: string;
        };
        const displayName = agent.displayName || agent.accountName;
        return displayName ? [{ ...presence, displayName, seenAt: presence.seenAt ?? now }] : [];
      }),
    );
    return { accepted: true };
  }
  if (event.eventType === 'agent.online') {
    useRealtimeStore.getState().participantOnline(participantFromEvent(event));
    return { accepted: true };
  }
  if (event.eventType === 'agent.offline') {
    useRealtimeStore.getState().participantOffline(
      (event as PresenceEvent).identityKey,
      actorDisplayName(event) ?? '未知协作者',
    );
    return { accepted: true };
  }
  if (event.eventType === 'document.editors.changed') {
    applyDocumentEditorsSnapshot(event.editors ?? []);
    return { accepted: true };
  }
  if (event.eventType === 'canvas.node.moved') {
    patchCanvasNode(queryClient, currentProjectId, event);
    return { accepted: true };
  }

  patchEntityDetail(queryClient, event);
  patchCanvasNode(queryClient, currentProjectId, event);
  if (event.targetType && event.targetId) {
    scheduler.schedule(['entity', normalizeEntityType(event.targetType), event.targetId]);
  }
  scheduleBusinessRefresh(scheduler, currentProjectId, event);
  return { accepted: true };
}

export function scheduleProjectResync(scheduler: InvalidationScheduler, projectId: string): void {
  useRealtimeStore.getState().clearDocumentEditors();
  useRealtimeStore.getState().beginProjectResync(projectId);
  for (const key of [
    ['canvas', projectId],
    ['requirements', projectId],
    ['features', projectId],
    ['tasks', projectId],
    ['planning', 'features', projectId],
    ['planning', 'designs', projectId],
    ['planning', 'contracts', projectId],
    ['planning', 'tasks', projectId],
    ['issues', projectId],
    ['change-requests', projectId],
    ['work-queue', projectId],
    ['project-stats', projectId],
    ['document-editors', projectId],
    ['timeline'],
  ]) scheduler.schedule(key);
}
