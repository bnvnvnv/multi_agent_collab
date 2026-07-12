import { Router, type Request } from 'express';
import { z } from 'zod';
import type pg from 'pg';
import { getPool, withTransaction } from '../../database/db.js';
import { assertProjectRole, requireScope, type AuthContext } from '../../common/auth.js';
import { Errors } from '../../common/errors.js';
import { h, parseBody, pathParam } from '../../common/http.js';
import { appLogger } from '../../observability/logger.js';
import {
  recordRuntimeWorkerError,
  recordRuntimeWorkerSuccess,
} from '../../observability/workers.js';

export const documentEditRouter = Router();

export const DOCUMENT_EDIT_SESSION_TTL_SECONDS = 90;
const CLEANUP_BATCH_SIZE = 500;
const documentTypeSchema = z.enum(['requirement', 'feature', 'design_doc', 'contract', 'task']);
type DocumentType = z.infer<typeof documentTypeSchema>;

const DOCUMENT_TABLES: Record<DocumentType, string> = {
  requirement: 'requirements',
  feature: 'features',
  design_doc: 'design_docs',
  contract: 'contracts',
  task: 'tasks',
};

function sessionId(req: Request): string {
  const value = pathParam(req, 'editorSessionId');
  if (!z.string().uuid().safeParse(value).success) {
    throw Errors.validation('editorSessionId 必须是 UUID');
  }
  return value;
}

function sameEditor(row: Record<string, unknown>, auth: AuthContext): boolean {
  return row.editor_account_id === auth.accountId
    && row.editor_api_key_id === auth.apiKeyId
    && (row.editor_agent_id ?? null) === (auth.agentId ?? null);
}

async function assertDocumentInProject(
  client: pg.PoolClient,
  projectId: string,
  documentType: DocumentType,
  documentId: string,
): Promise<void> {
  const table = DOCUMENT_TABLES[documentType];
  const target = (
    await client.query(
      `SELECT id FROM ${table} WHERE id = $1 AND project_id = $2 AND deleted_at IS NULL`,
      [documentId, projectId],
    )
  ).rows[0];
  if (!target) throw Errors.notFound(documentType, documentId);
}

function toEditor(row: Record<string, unknown>) {
  return {
    editorSessionId: row.id,
    documentType: row.document_type,
    documentId: row.document_id,
    editor: {
      accountId: row.editor_account_id,
      accountName: row.account_name,
      apiKeyId: row.editor_api_key_id,
      agentId: row.editor_agent_id ?? null,
      agentName: row.agent_name ?? null,
      agentRole: row.agent_role ?? null,
    },
    acquiredAt: row.acquired_at,
    heartbeatAt: row.heartbeat_at,
    expiresAt: row.expires_at,
  };
}

async function loadSnapshot(client: pg.Pool | pg.PoolClient, projectId: string) {
  const rows = (
    await client.query(
      `SELECT session.*, account.display_name AS account_name,
              agent.name AS agent_name, agent.role AS agent_role
         FROM document_edit_sessions session
         JOIN accounts account ON account.id = session.editor_account_id
         LEFT JOIN agent_identities agent ON agent.id = session.editor_agent_id
        WHERE session.project_id = $1 AND session.expires_at > now()
        ORDER BY session.document_type, session.document_id, session.acquired_at, session.id`,
      [projectId],
    )
  ).rows;
  return {
    projectId,
    ttlSeconds: DOCUMENT_EDIT_SESSION_TTL_SECONDS,
    editors: rows.map(toEditor),
  };
}

async function publishSnapshot(client: pg.PoolClient, projectId: string) {
  const snapshot = await loadSnapshot(client, projectId);
  await client.query(
    `INSERT INTO event_outbox (event_type, payload) VALUES ('document.editors.changed', $1)`,
    [JSON.stringify({ eventType: 'document.editors.changed', ...snapshot })],
  );
  return snapshot;
}

async function lockProject(client: pg.PoolClient, projectId: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `document-edit-sessions:${projectId}`,
  ]);
}

async function lockSession(client: pg.PoolClient, editorSessionId: string): Promise<void> {
  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `document-edit-session:${editorSessionId}`,
  ]);
}

async function deleteExpiredForProject(client: pg.PoolClient, projectId: string): Promise<number> {
  const deleted = await client.query(
    `DELETE FROM document_edit_sessions WHERE project_id = $1 AND expires_at <= now()`,
    [projectId],
  );
  return deleted.rowCount ?? 0;
}

/** Multi-instance safe sweeper: only projects whose rows were actually deleted emit a new snapshot. */
export async function cleanupExpiredDocumentEditSessions(): Promise<number> {
  return withTransaction(async (client) => {
    const expired = (
      await client.query(
        `SELECT id, project_id FROM document_edit_sessions
          WHERE expires_at <= now()
          ORDER BY expires_at, id
          LIMIT $1`,
        [CLEANUP_BATCH_SIZE],
      )
    ).rows;
    if (!expired.length) return 0;
    const projectIds = [...new Set(expired.map((row) => row.project_id as string))].sort();
    for (const projectId of projectIds) await lockProject(client, projectId);
    const ids = expired.map((row) => row.id as string);
    const deleted = (
      await client.query(
        `DELETE FROM document_edit_sessions
          WHERE id = ANY($1::uuid[]) AND expires_at <= now()
          RETURNING project_id`,
        [ids],
      )
    ).rows;
    const changedProjects = [...new Set(deleted.map((row) => row.project_id as string))].sort();
    for (const projectId of changedProjects) await publishSnapshot(client, projectId);
    return deleted.length;
  });
}

let cleanupTimer: NodeJS.Timeout | null = null;
let cleanupCycle: Promise<void> | null = null;

async function runDocumentEditCleanupCycle(): Promise<void> {
  await cleanupExpiredDocumentEditSessions();
  recordRuntimeWorkerSuccess('document_edit');
}

function scheduleDocumentEditCleanup(): void {
  if (cleanupCycle) return;
  cleanupCycle = runDocumentEditCleanupCycle()
    .catch((error) => {
      recordRuntimeWorkerError('document_edit', error);
      appLogger.error('document_edit_cleanup_failed', { error });
    })
    .finally(() => {
      cleanupCycle = null;
    });
}

export async function startDocumentEditSessionService(): Promise<void> {
  if (cleanupTimer) return;
  const configured = Number(process.env.DOCUMENT_EDIT_CLEANUP_MS ?? 15_000);
  const interval = Number.isFinite(configured)
    ? Math.min(60_000, Math.max(5_000, Math.floor(configured)))
    : 15_000;
  await runDocumentEditCleanupCycle();
  cleanupTimer = setInterval(scheduleDocumentEditCleanup, interval);
  cleanupTimer.unref();
}

export async function stopDocumentEditSessionService(): Promise<void> {
  if (cleanupTimer) clearInterval(cleanupTimer);
  cleanupTimer = null;
  await cleanupCycle?.catch(() => undefined);
  cleanupCycle = null;
}

documentEditRouter.get(
  '/projects/:projectId/document-edit-sessions',
  h(async (req, res) => {
    const projectId = pathParam(req, 'projectId');
    await assertProjectRole(getPool(), req.auth, projectId, 'read');
    await cleanupExpiredDocumentEditSessions();
    res.json(await loadSnapshot(getPool(), projectId));
  }),
);

documentEditRouter.put(
  '/projects/:projectId/document-edit-sessions/:editorSessionId',
  h(async (req, res) => {
    requireScope(req.auth, 'document_edit_session', 'update');
    const projectId = pathParam(req, 'projectId');
    const id = sessionId(req);
    const body = parseBody(
      z.object({
        documentType: documentTypeSchema,
        documentId: z.string().uuid(),
      }).strict(),
      req.body,
    );
    const result = await withTransaction(async (client) => {
      await assertProjectRole(client, req.auth, projectId, 'write');
      await lockSession(client, id);
      await lockProject(client, projectId);
      await deleteExpiredForProject(client, projectId);
      await assertDocumentInProject(client, projectId, body.documentType, body.documentId);
      const existing = (
        await client.query('SELECT * FROM document_edit_sessions WHERE id = $1 FOR UPDATE', [id])
      ).rows[0];
      let acquired = false;
      if (existing) {
        if (existing.project_id !== projectId) throw Errors.notFound('编辑会话', id);
        if (!sameEditor(existing, req.auth)) {
          throw Errors.forbidden('editorSessionId 已由其他身份占用', { projectId, editorSessionId: id });
        }
        if (existing.document_type !== body.documentType || existing.document_id !== body.documentId) {
          throw Errors.conflict('EDITOR_SESSION_TARGET_MISMATCH', '同一 editorSessionId 不能切换目标文档', {
            editorSessionId: id,
          });
        }
        await client.query(
          `UPDATE document_edit_sessions
              SET heartbeat_at = now(), expires_at = now() + interval '90 seconds', updated_at = now()
            WHERE id = $1`,
          [id],
        );
      } else {
        acquired = true;
        await client.query(
          `INSERT INTO document_edit_sessions
             (id, project_id, document_type, document_id,
              editor_account_id, editor_api_key_id, editor_agent_id, expires_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,now() + interval '90 seconds')`,
          [
            id,
            projectId,
            body.documentType,
            body.documentId,
            req.auth.accountId,
            req.auth.apiKeyId,
            req.auth.agentId,
          ],
        );
      }
      const snapshot = await publishSnapshot(client, projectId);
      const session = snapshot.editors.find((editor) => editor.editorSessionId === id);
      return { acquired, session, snapshot };
    });
    res.json(result);
  }),
);

documentEditRouter.delete(
  '/projects/:projectId/document-edit-sessions/:editorSessionId',
  h(async (req, res) => {
    requireScope(req.auth, 'document_edit_session', 'update');
    const projectId = pathParam(req, 'projectId');
    const id = sessionId(req);
    await withTransaction(async (client) => {
      await assertProjectRole(client, req.auth, projectId, 'write');
      await lockSession(client, id);
      await lockProject(client, projectId);
      const expired = await deleteExpiredForProject(client, projectId);
      const existing = (
        await client.query('SELECT * FROM document_edit_sessions WHERE id = $1 FOR UPDATE', [id])
      ).rows[0];
      if (!existing) {
        if (expired > 0) await publishSnapshot(client, projectId);
        return;
      }
      if (existing.project_id !== projectId) throw Errors.notFound('编辑会话', id);
      if (!sameEditor(existing, req.auth)) {
        throw Errors.forbidden('只有原编辑身份可以释放该会话', { projectId, editorSessionId: id });
      }
      await client.query('DELETE FROM document_edit_sessions WHERE id = $1', [id]);
      await publishSnapshot(client, projectId);
    });
    res.status(204).end();
  }),
);
