import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getPool } from '../../database/db.js';
import { createTestApp, destroyTestApp, seedIds } from '../../test/setup.js';
import { PresenceLeaseStore, presenceIdentityKey, type PresenceIdentity } from './presence.js';

let projectId: string;
let identity: PresenceIdentity;
let firstInstance: PresenceLeaseStore;
let secondInstance: PresenceLeaseStore;
let firstReplicaPool: pg.Pool;
let secondReplicaPool: pg.Pool;

beforeAll(async () => {
  await createTestApp();
  const ids = await seedIds();
  projectId = ids.projectId;
  const principal = (
    await getPool().query(
      `SELECT a.display_name AS account_name, k.bound_agent_id AS agent_id, ai.name AS agent_name
         FROM accounts a
         JOIN api_keys k ON k.account_id = a.id
         LEFT JOIN agent_identities ai ON ai.id = k.bound_agent_id
        WHERE a.id = $1 AND k.id = $2`,
      [ids.accountId, ids.apiKeyId],
    )
  ).rows[0];
  identity = {
    accountId: ids.accountId,
    accountName: principal.account_name,
    apiKeyId: ids.apiKeyId,
    agentId: principal.agent_id,
    agentName: principal.agent_name,
  };
  firstReplicaPool = new pg.Pool({ ...getPool().options, max: 2 });
  secondReplicaPool = new pg.Pool({ ...getPool().options, max: 2 });
  firstInstance = new PresenceLeaseStore(() => firstReplicaPool, 'presence-instance-a', 45);
  secondInstance = new PresenceLeaseStore(() => secondReplicaPool, 'presence-instance-b', 45);
});

beforeEach(async () => {
  await getPool().query('DELETE FROM presence_sessions');
  await getPool().query("DELETE FROM event_outbox WHERE event_type IN ('agent.online', 'agent.offline')");
});

afterAll(async () => {
  await Promise.all([firstReplicaPool.end(), secondReplicaPool.end()]);
  await destroyTestApp();
});

describe('PresenceLeaseStore', () => {
  it('shares snapshots across instances and keeps a multi-tab identity online until its last tab closes', async () => {
    const firstTab = randomUUID();
    const secondTab = randomUUID();

    await expect(firstInstance.register(firstTab, projectId, identity)).resolves.toEqual({ transitionedOnline: true });
    await expect(secondInstance.register(secondTab, projectId, identity)).resolves.toEqual({ transitionedOnline: false });

    const [firstSnapshot, secondSnapshot] = await Promise.all([
      firstInstance.snapshot(projectId),
      secondInstance.snapshot(projectId),
    ]);
    expect(firstSnapshot).toEqual(secondSnapshot);
    expect(firstSnapshot).toMatchObject([{
      identityKey: presenceIdentityKey(projectId, identity),
      accountId: identity.accountId,
      apiKeyId: identity.apiKeyId,
      agentId: identity.agentId,
      connectionCount: 2,
    }]);

    await expect(firstInstance.disconnect(firstTab)).resolves.toEqual({ transitionedOffline: false });
    expect((await secondInstance.snapshot(projectId))[0].connectionCount).toBe(1);
    const whileSecondTabOpen = await getPool().query(
      "SELECT event_type FROM event_outbox WHERE event_type IN ('agent.online', 'agent.offline') ORDER BY project_sequence",
    );
    expect(whileSecondTabOpen.rows.map((row) => row.event_type)).toEqual(['agent.online']);

    await expect(secondInstance.disconnect(secondTab)).resolves.toEqual({ transitionedOffline: true });
    expect(await firstInstance.snapshot(projectId)).toEqual([]);
    const transitions = await getPool().query(
      "SELECT event_type FROM event_outbox WHERE event_type IN ('agent.online', 'agent.offline') ORDER BY project_sequence",
    );
    expect(transitions.rows.map((row) => row.event_type)).toEqual(['agent.online', 'agent.offline']);
  });

  it('renews only the owning instance lease', async () => {
    const connectionId = randomUUID();
    await firstInstance.register(connectionId, projectId, identity);
    const before = (
      await getPool().query(
        'SELECT expires_at FROM presence_sessions WHERE connection_id = $1 AND instance_id = $2',
        [connectionId, firstInstance.instanceId],
      )
    ).rows[0].expires_at as Date;

    await expect(secondInstance.heartbeat(connectionId)).resolves.toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(firstInstance.heartbeat(connectionId)).resolves.toBe(true);
    const after = (
      await getPool().query(
        'SELECT expires_at FROM presence_sessions WHERE connection_id = $1 AND instance_id = $2',
        [connectionId, firstInstance.instanceId],
      )
    ).rows[0].expires_at as Date;
    expect(after.getTime()).toBeGreaterThan(before.getTime());
  });

  it('expires a crashed instance once and emits the final offline transition', async () => {
    const crashedConnection = randomUUID();
    await firstInstance.register(crashedConnection, projectId, identity);
    await getPool().query(
      `UPDATE presence_sessions
          SET heartbeat_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute'
        WHERE connection_id = $1 AND instance_id = $2`,
      [crashedConnection, firstInstance.instanceId],
    );

    await expect(firstInstance.heartbeat(crashedConnection)).resolves.toBe(false);
    await expect(secondInstance.cleanupExpired()).resolves.toEqual({ deletedSessions: 1, offlineTransitions: 1 });
    await expect(firstInstance.cleanupExpired()).resolves.toEqual({ deletedSessions: 0, offlineTransitions: 0 });
    expect(await secondInstance.snapshot(projectId)).toEqual([]);
    const transitions = await getPool().query(
      "SELECT event_type FROM event_outbox WHERE event_type IN ('agent.online', 'agent.offline') ORDER BY project_sequence",
    );
    expect(transitions.rows.map((row) => row.event_type)).toEqual(['agent.online', 'agent.offline']);
  });

  it('re-registers an expired heartbeat as offline then online instead of duplicating online state', async () => {
    const connectionId = randomUUID();
    await firstInstance.register(connectionId, projectId, identity);
    await getPool().query(
      `UPDATE presence_sessions
          SET heartbeat_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute'
        WHERE connection_id = $1 AND instance_id = $2`,
      [connectionId, firstInstance.instanceId],
    );

    await expect(firstInstance.heartbeat(connectionId)).resolves.toBe(false);
    await expect(firstInstance.register(connectionId, projectId, identity)).resolves.toEqual({
      transitionedOnline: true,
    });
    const transitions = await getPool().query(
      "SELECT event_type FROM event_outbox WHERE event_type IN ('agent.online', 'agent.offline') ORDER BY project_sequence",
    );
    expect(transitions.rows.map((row) => row.event_type)).toEqual([
      'agent.online',
      'agent.offline',
      'agent.online',
    ]);
    expect((await secondInstance.snapshot(projectId))[0].connectionCount).toBe(1);
  });
});
