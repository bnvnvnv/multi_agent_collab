import { create } from 'zustand';

export interface OnlineParticipant {
  accountId?: string;
  accountName?: string;
  apiKeyId?: string;
  agentId?: string | null;
  agentName?: string | null;
  identityKey?: string;
  displayName: string;
  seenAt: string;
  connectionCount?: number;
}

export interface SequenceDecision {
  status: 'accepted' | 'duplicate' | 'gap' | 'invalid';
  previous?: string;
  expected?: string;
  received: string;
}

export interface DocumentEditorPresence {
  editorSessionId: string;
  accountId: string;
  accountName?: string;
  apiKeyId?: string;
  agentId?: string | null;
  agentName?: string | null;
  displayName: string;
  expiresAt: string;
  isMe?: boolean;
}

export interface DocumentEditorEntry extends DocumentEditorPresence {
  documentType: string;
  documentId: string;
}

function documentKey(entityType: string, entityId: string): string {
  return `${entityType}:${entityId}`;
}

interface RealtimeState {
  projectId: string | null;
  connected: boolean;
  onlineParticipants: Record<string, OnlineParticipant>;
  documentEditors: Record<string, DocumentEditorPresence[]>;
  lastSequenceByProject: Record<string, string>;
  resyncRequiredByProject: Record<string, boolean>;
  resetProject: (projectId: string | null) => void;
  setConnected: (connected: boolean) => void;
  replaceParticipants: (participants: OnlineParticipant[]) => void;
  participantOnline: (participant: OnlineParticipant) => void;
  participantOffline: (identityKey: string | undefined, displayName: string) => void;
  setDocumentEditors: (entityType: string, entityId: string, editors: DocumentEditorPresence[]) => void;
  replaceDocumentEditors: (editors: DocumentEditorEntry[]) => void;
  clearDocumentEditors: () => void;
  beginProjectResync: (projectId: string) => void;
  completeProjectResync: (projectId: string) => void;
  recordSequence: (projectId: string, sequence: string) => SequenceDecision;
}

function participantStorageKey(
  participants: Record<string, OnlineParticipant>,
  participant: OnlineParticipant,
): string {
  if (participant.identityKey) {
    const existing = Object.entries(participants)
      .find(([, current]) => current.identityKey === participant.identityKey)?.[0];
    if (existing) return existing;
  }
  if (!participants[participant.displayName]) return participant.displayName;
  let suffix = 2;
  while (participants[`${participant.displayName} (${suffix})`]) suffix += 1;
  return `${participant.displayName} (${suffix})`;
}

function participantsByIdentity(participants: OnlineParticipant[]): Record<string, OnlineParticipant> {
  const result: Record<string, OnlineParticipant> = {};
  for (const participant of participants) {
    result[participantStorageKey(result, participant)] = participant;
  }
  return result;
}

export const useRealtimeStore = create<RealtimeState>()((set) => ({
  projectId: null,
  connected: false,
  onlineParticipants: {},
  documentEditors: {},
  lastSequenceByProject: {},
  resyncRequiredByProject: {},
  resetProject: (projectId) =>
    set((state) =>
      state.projectId === projectId
        ? state
        : { projectId, connected: false, onlineParticipants: {}, documentEditors: {} },
    ),
  setConnected: (connected) => set({ connected }),
  replaceParticipants: (participants) =>
    set({ onlineParticipants: participantsByIdentity(participants) }),
  participantOnline: (participant) =>
    set((state) => {
      const onlineParticipants = { ...state.onlineParticipants };
      onlineParticipants[participantStorageKey(onlineParticipants, participant)] = participant;
      return { onlineParticipants };
    }),
  participantOffline: (identityKey, displayName) =>
    set((state) => {
      const onlineParticipants = { ...state.onlineParticipants };
      const key = identityKey
        ? Object.entries(onlineParticipants).find(([, participant]) => participant.identityKey === identityKey)?.[0]
        : displayName;
      if (key) delete onlineParticipants[key];
      return { onlineParticipants };
    }),
  setDocumentEditors: (entityType, entityId, editors) =>
    set((state) => ({
      documentEditors: { ...state.documentEditors, [documentKey(entityType, entityId)]: editors },
    })),
  replaceDocumentEditors: (editors) => {
    const documentEditors: Record<string, DocumentEditorPresence[]> = {};
    for (const editor of editors) {
      const key = documentKey(editor.documentType, editor.documentId);
      (documentEditors[key] ??= []).push(editor);
    }
    set({ documentEditors });
  },
  clearDocumentEditors: () => set({ documentEditors: {} }),
  beginProjectResync: (projectId) => set((state) => ({
    resyncRequiredByProject: { ...state.resyncRequiredByProject, [projectId]: true },
  })),
  completeProjectResync: (projectId) => set((state) => {
    const resyncRequiredByProject = { ...state.resyncRequiredByProject };
    delete resyncRequiredByProject[projectId];
    return { resyncRequiredByProject };
  }),
  recordSequence: (projectId, sequence) => {
    let decision: SequenceDecision = { status: 'invalid', received: sequence };
    set((state) => {
      if (!/^(0|[1-9][0-9]*)$/.test(sequence)) return state;
      const current = state.lastSequenceByProject[projectId];
      if (current === undefined) {
        decision = { status: 'accepted', received: sequence };
        return { lastSequenceByProject: { ...state.lastSequenceByProject, [projectId]: sequence } };
      }
      const nextValue = BigInt(sequence);
      const currentValue = BigInt(current);
      if (nextValue <= currentValue) {
        decision = { status: 'duplicate', previous: current, received: sequence };
        return state;
      }
      const expected = (currentValue + 1n).toString();
      decision = {
        status: nextValue === currentValue + 1n ? 'accepted' : 'gap',
        previous: current,
        expected,
        received: sequence,
      };
      return {
        lastSequenceByProject: { ...state.lastSequenceByProject, [projectId]: sequence },
      };
    });
    return decision;
  },
}));

export function editorsForDocument(
  state: Pick<RealtimeState, 'documentEditors'>,
  entityType: string,
  entityId: string,
): DocumentEditorPresence[] {
  return state.documentEditors[documentKey(entityType, entityId)] ?? [];
}
