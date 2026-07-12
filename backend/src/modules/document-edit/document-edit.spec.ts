import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { getPool } from '../../database/db.js';
import { createTestApp, destroyTestApp, DEV_AUTH, seedIds } from '../../test/setup.js';
import {
  prepareFeatureDesignApproved,
  createTask,
  registerMember,
  type Actor,
} from '../../test/helpers.js';
import { cleanupExpiredDocumentEditSessions } from './document-edit.controller.js';

let app: Express;
let projectId: string;
let otherProjectId: string;
let developer: Actor;
let viewer: Actor;
let outsider: Actor;
let targets: Array<{ documentType: 'requirement' | 'feature' | 'design_doc' | 'contract' | 'task'; documentId: string }>;

beforeAll(async () => {
  app = await createTestApp();
  projectId = (await seedIds()).projectId;
  developer = await registerMember(app, projectId, 'document-editor-developer', 'developer');
  viewer = await registerMember(app, projectId, 'document-editor-viewer', 'viewer');
  outsider = await registerMember(app, projectId, 'document-editor-outsider', 'viewer');
  await getPool().query('DELETE FROM project_members WHERE project_id = $1 AND account_id = $2', [
    projectId,
    outsider.accountId,
  ]);

  const otherProject = await request(app)
    .post('/api/v1/projects')
    .set(DEV_AUTH)
    .send({ name: `document-lock-other-${crypto.randomUUID()}` });
  expect(otherProject.status).toBe(201);
  otherProjectId = otherProject.body.id;

  const reviewer = await registerMember(app, projectId, 'document-lock-reviewer');
  const prepared = await prepareFeatureDesignApproved(app, projectId, reviewer, 'document-lock');
  const { requirement, feature, design, contract } = prepared;
  const task = await createTask(app, projectId, [feature.id], { title: 'document-lock-task' });
  targets = [
    { documentType: 'requirement', documentId: requirement.id },
    { documentType: 'feature', documentId: feature.id },
    { documentType: 'design_doc', documentId: design.id },
    { documentType: 'contract', documentId: contract.id },
    { documentType: 'task', documentId: task.id },
  ];
});

afterAll(destroyTestApp);
afterEach(async () => {
  await getPool().query('DELETE FROM document_edit_sessions');
});

function putSession(
  id: string,
  target = targets[0],
  auth: Actor['auth'] | typeof DEV_AUTH = DEV_AUTH,
  forProjectId = projectId,
) {
  return request(app)
    .put(`/api/v1/projects/${forProjectId}/document-edit-sessions/${id}`)
    .set(auth)
    .send(target);
}

function deleteSession(
  id: string,
  auth: Actor['auth'] | typeof DEV_AUTH = DEV_AUTH,
  forProjectId = projectId,
) {
  return request(app)
    .delete(`/api/v1/projects/${forProjectId}/document-edit-sessions/${id}`)
    .set(auth);
}

describe('document edit sessions', () => {
  it('五类文档均支持 acquire/heartbeat/release，同 session 并发 PUT 只保留一行', async () => {
    const ids = targets.map(() => crypto.randomUUID());
    const firstPair = await Promise.all([
      putSession(ids[0], targets[0]),
      putSession(ids[0], targets[0]),
    ]);
    expect(firstPair.map((response) => response.status)).toEqual([200, 200]);
    expect(firstPair.filter((response) => response.body.acquired === true)).toHaveLength(1);
    for (let index = 1; index < targets.length; index += 1) {
      const acquired = await putSession(ids[index], targets[index]);
      expect(acquired.status, JSON.stringify(acquired.body)).toBe(200);
      expect(acquired.body.acquired).toBe(true);
    }

    const count = (
      await getPool().query('SELECT count(*)::int AS n FROM document_edit_sessions WHERE id = ANY($1::uuid[])', [ids])
    ).rows[0].n;
    expect(count).toBe(5);
    const snapshot = await request(app)
      .get(`/api/v1/projects/${projectId}/document-edit-sessions`)
      .set(DEV_AUTH);
    expect(snapshot.status).toBe(200);
    expect(snapshot.body.ttlSeconds).toBe(90);
    expect(snapshot.body.editors.map((editor: { documentType: string }) => editor.documentType).sort()).toEqual(
      ['contract', 'design_doc', 'feature', 'requirement', 'task'],
    );
    const ownerEditor = snapshot.body.editors.find(
      (editor: { editorSessionId: string }) => editor.editorSessionId === ids[0],
    );
    expect(ownerEditor.editor).toMatchObject({
      accountName: 'demo-owner',
      apiKeyId: expect.any(String),
      agentId: null,
      agentName: null,
    });
    expect(new Date(ownerEditor.expiresAt).getTime() - new Date(ownerEditor.heartbeatAt).getTime()).toBe(90_000);

    for (const id of ids) {
      expect((await deleteSession(id)).status).toBe(204);
      expect((await deleteSession(id)).status).toBe(204);
    }
    expect((await getPool().query('SELECT count(*)::int AS n FROM document_edit_sessions')).rows[0].n).toBe(0);
  });

  it('同一文档允许多人 advisory 编辑，viewer/外部成员/非持有者不能篡改会话', async () => {
    const ownerId = crypto.randomUUID();
    const developerId = crypto.randomUUID();
    const [owner, other] = await Promise.all([
      putSession(ownerId),
      putSession(developerId, targets[0], developer.auth),
    ]);
    expect(owner.status).toBe(200);
    expect(other.status).toBe(200);

    const visible = await request(app)
      .get(`/api/v1/projects/${projectId}/document-edit-sessions`)
      .set(viewer.auth);
    expect(visible.status).toBe(200);
    const sameDocument = visible.body.editors.filter(
      (editor: { documentId: string }) => editor.documentId === targets[0].documentId,
    );
    expect(sameDocument).toHaveLength(2);

    expect((await putSession(crypto.randomUUID(), targets[0], viewer.auth)).status).toBe(403);
    expect((await putSession(ownerId, targets[0], developer.auth)).status).toBe(403);
    expect((await deleteSession(ownerId, developer.auth)).status).toBe(403);
    expect(
      (await request(app).get(`/api/v1/projects/${projectId}/document-edit-sessions`).set(outsider.auth)).status,
    ).toBe(403);

    expect((await deleteSession(developerId, developer.auth)).status).toBe(204);
    expect((await deleteSession(ownerId)).status).toBe(204);
  });

  it('项目路径与目标文档必须同源，session 不能切换目标或跨项目泄露', async () => {
    const crossProject = await putSession(crypto.randomUUID(), targets[0], DEV_AUTH, otherProjectId);
    expect(crossProject.status).toBe(404);

    const missing = await putSession(crypto.randomUUID(), {
      documentType: 'requirement',
      documentId: crypto.randomUUID(),
    });
    expect(missing.status).toBe(404);

    const id = crypto.randomUUID();
    expect((await putSession(id, targets[0])).status).toBe(200);
    const switched = await putSession(id, targets[1]);
    expect(switched.status).toBe(409);
    expect(switched.body.code).toBe('EDITOR_SESSION_TARGET_MISMATCH');
    const otherSnapshot = await request(app)
      .get(`/api/v1/projects/${otherProjectId}/document-edit-sessions`)
      .set(DEV_AUTH);
    expect(otherSnapshot.status).toBe(200);
    expect(otherSnapshot.body.editors).toEqual([]);
    await deleteSession(id);
  });

  it('过期清理删除会话并只向 outbox 发布全量快照，不写 Timeline', async () => {
    const id = crypto.randomUUID();
    expect((await putSession(id)).status).toBe(200);
    await getPool().query(
      `UPDATE document_edit_sessions
          SET heartbeat_at = now() - interval '2 minutes', expires_at = now() - interval '1 second'
        WHERE id = $1`,
      [id],
    );
    expect(await cleanupExpiredDocumentEditSessions()).toBe(1);
    expect((await getPool().query('SELECT 1 FROM document_edit_sessions WHERE id = $1', [id])).rows).toHaveLength(0);

    const latestEvent = (
      await getPool().query(
        `SELECT payload FROM event_outbox
          WHERE event_type = 'document.editors.changed' AND project_id = $1
          ORDER BY project_sequence DESC LIMIT 1`,
        [projectId],
      )
    ).rows[0];
    expect(latestEvent.payload).toMatchObject({
      eventType: 'document.editors.changed',
      projectId,
      ttlSeconds: 90,
      editors: [],
    });
    const timelineCount = (
      await getPool().query(
        `SELECT count(*)::int AS n FROM timeline_events WHERE event_type = 'document.editors.changed'`,
      )
    ).rows[0].n;
    expect(timelineCount).toBe(0);
  });
});
