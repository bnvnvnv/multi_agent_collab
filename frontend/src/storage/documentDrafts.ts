import { openDB, type DBSchema, type IDBPDatabase } from 'idb';

const DATABASE_NAME = 'multi-agent-collab-document-drafts';
const DATABASE_VERSION = 1;
const STORE_NAME = 'documentDrafts';

export interface DocumentDraftKey {
  accountId: string;
  projectId: string;
  entityType: string;
  entityId: string;
}

export interface DocumentDraft extends DocumentDraftKey {
  baseVersion: number;
  baseContent: string;
  localContent: string;
  updatedAt: string;
}

export type SaveDocumentDraftInput = Omit<DocumentDraft, 'updatedAt'>;

type DocumentDraftCompoundKey = [
  accountId: string,
  projectId: string,
  entityType: string,
  entityId: string,
];

interface DocumentDraftDatabase extends DBSchema {
  documentDrafts: {
    key: DocumentDraftCompoundKey;
    value: DocumentDraft;
    indexes: {
      byAccountAndProject: [accountId: string, projectId: string];
    };
  };
}

let databasePromise: Promise<IDBPDatabase<DocumentDraftDatabase>> | undefined;

function getDatabase(): Promise<IDBPDatabase<DocumentDraftDatabase>> {
  if (typeof indexedDB === 'undefined') {
    throw new Error('Document drafts require IndexedDB support');
  }

  databasePromise ??= openDB<DocumentDraftDatabase>(DATABASE_NAME, DATABASE_VERSION, {
    upgrade(database) {
      if (database.objectStoreNames.contains(STORE_NAME)) return;

      const store = database.createObjectStore(STORE_NAME, {
        keyPath: ['accountId', 'projectId', 'entityType', 'entityId'],
      });
      store.createIndex('byAccountAndProject', ['accountId', 'projectId']);
    },
  });

  return databasePromise;
}

function toCompoundKey(key: DocumentDraftKey): DocumentDraftCompoundKey {
  return [key.accountId, key.projectId, key.entityType, key.entityId];
}

export async function saveDocumentDraft(input: SaveDocumentDraftInput): Promise<DocumentDraft> {
  const draft: DocumentDraft = {
    ...input,
    updatedAt: new Date().toISOString(),
  };

  const database = await getDatabase();
  await database.put(STORE_NAME, draft);
  return draft;
}

export async function getDocumentDraft(key: DocumentDraftKey): Promise<DocumentDraft | undefined> {
  const database = await getDatabase();
  return database.get(STORE_NAME, toCompoundKey(key));
}

export async function deleteDocumentDraft(key: DocumentDraftKey): Promise<void> {
  const database = await getDatabase();
  await database.delete(STORE_NAME, toCompoundKey(key));
}
