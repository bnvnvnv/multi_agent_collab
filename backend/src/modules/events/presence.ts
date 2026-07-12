import type pg from 'pg';

export interface PresenceIdentity {
  accountId: string;
  accountName: string;
  apiKeyId: string;
  agentId: string | null;
  agentName: string | null;
}

export interface PresenceSnapshotEntry extends PresenceIdentity {
  identityKey: string;
  displayName: string;
  connectionCount: number;
  seenAt: string;
}

export interface PresenceCleanupResult {
  deletedSessions: number;
  offlineTransitions: number;
}

interface PresenceRow {
  project_id: string;
  account_id: string;
  account_name: string;
  api_key_id: string;
  agent_id: string | null;
  agent_name: string | null;
  expires_at?: string | Date;
}

interface SnapshotRow extends PresenceRow {
  connection_count: number;
  seen_at: string | Date;
}

type PoolProvider = () => pg.Pool;

export function presenceIdentityKey(projectId: string, identity: PresenceIdentity): string {
  return `${projectId}:${identity.accountId}:${identity.apiKeyId}:${identity.agentId ?? '-'}`;
}

export function presenceDisplayName(identity: PresenceIdentity): string {
  return identity.agentName ? `${identity.accountName}/${identity.agentName}` : identity.accountName;
}

function identityFromRow(row: PresenceRow): PresenceIdentity {
  return {
    accountId: row.account_id,
    accountName: row.account_name,
    apiKeyId: row.api_key_id,
    agentId: row.agent_id,
    agentName: row.agent_name,
  };
}

function identityParams(projectId: string, identity: PresenceIdentity): unknown[] {
  return [projectId, identity.accountId, identity.apiKeyId, identity.agentId];
}

async function withTransaction<T>(pool: pg.Pool, action: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await action(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

async function lockIdentity(client: pg.PoolClient, projectId: string, identity: PresenceIdentity): Promise<void> {
  await client.query(
    'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
    [presenceIdentityKey(projectId, identity)],
  );
}

async function hasActiveSession(
  client: pg.PoolClient,
  projectId: string,
  identity: PresenceIdentity,
): Promise<boolean> {
  const row = (
    await client.query(
      `SELECT EXISTS (
         SELECT 1 FROM presence_sessions
          WHERE project_id = $1 AND account_id = $2 AND api_key_id = $3
            AND agent_id IS NOT DISTINCT FROM $4::uuid AND expires_at > now()
       ) AS active`,
      identityParams(projectId, identity),
    )
  ).rows[0];
  return row.active === true;
}

async function insertTransitionEvent(
  client: pg.PoolClient,
  eventType: 'agent.online' | 'agent.offline',
  projectId: string,
  identity: PresenceIdentity,
): Promise<void> {
  await client.query(
    `INSERT INTO event_outbox (project_id, event_type, payload) VALUES ($1, $2, $3)`,
    [
      projectId,
      eventType,
      JSON.stringify({
        eventType,
        projectId,
        identityKey: presenceIdentityKey(projectId, identity),
        accountId: identity.accountId,
        accountName: identity.accountName,
        apiKeyId: identity.apiKeyId,
        agentId: identity.agentId,
        agentName: identity.agentName,
        at: new Date().toISOString(),
      }),
    ],
  );
}

export class PresenceLeaseStore {
  constructor(
    private readonly poolProvider: PoolProvider,
    readonly instanceId: string,
    readonly ttlSeconds: number,
  ) {
    if (!instanceId.trim()) throw new Error('Presence instanceId must not be empty');
    if (!Number.isInteger(ttlSeconds) || ttlSeconds < 1) {
      throw new Error('Presence ttlSeconds must be a positive integer');
    }
  }

  async register(
    connectionId: string,
    projectId: string,
    identity: PresenceIdentity,
  ): Promise<{ transitionedOnline: boolean }> {
    return withTransaction(this.poolProvider(), async (client) => {
      await lockIdentity(client, projectId, identity);
      const wasOnline = await hasActiveSession(client, projectId, identity);
      const expired = await client.query(
        `DELETE FROM presence_sessions
          WHERE project_id = $1 AND account_id = $2 AND api_key_id = $3
            AND agent_id IS NOT DISTINCT FROM $4::uuid AND expires_at <= now()`,
        identityParams(projectId, identity),
      );
      if (!wasOnline && expired.rowCount) {
        await insertTransitionEvent(client, 'agent.offline', projectId, identity);
      }
      const upserted = await client.query(
        `INSERT INTO presence_sessions
           (connection_id, instance_id, project_id, account_id, api_key_id, agent_id,
            account_name, agent_name, heartbeat_at, expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now(),now() + make_interval(secs => $9))
         ON CONFLICT (connection_id, instance_id) DO UPDATE
         SET account_name = EXCLUDED.account_name, agent_name = EXCLUDED.agent_name,
             heartbeat_at = now(), expires_at = now() + make_interval(secs => $9)
         WHERE presence_sessions.project_id = EXCLUDED.project_id
           AND presence_sessions.account_id = EXCLUDED.account_id
           AND presence_sessions.api_key_id = EXCLUDED.api_key_id
           AND presence_sessions.agent_id IS NOT DISTINCT FROM EXCLUDED.agent_id`,
        [
          connectionId,
          this.instanceId,
          projectId,
          identity.accountId,
          identity.apiKeyId,
          identity.agentId,
          identity.accountName,
          identity.agentName,
          this.ttlSeconds,
        ],
      );
      if (upserted.rowCount !== 1) throw new Error('Presence connection identity collision');
      if (!wasOnline) await insertTransitionEvent(client, 'agent.online', projectId, identity);
      return { transitionedOnline: !wasOnline };
    });
  }

  async heartbeat(connectionId: string): Promise<boolean> {
    const updated = await this.poolProvider().query(
      `UPDATE presence_sessions
          SET heartbeat_at = now(), expires_at = now() + make_interval(secs => $3)
        WHERE connection_id = $1 AND instance_id = $2 AND expires_at > now()`,
      [connectionId, this.instanceId, this.ttlSeconds],
    );
    return updated.rowCount === 1;
  }

  async disconnect(connectionId: string): Promise<{ transitionedOffline: boolean }> {
    const existing = (
      await this.poolProvider().query<PresenceRow>(
        `SELECT project_id, account_id, account_name, api_key_id, agent_id, agent_name
           FROM presence_sessions WHERE connection_id = $1 AND instance_id = $2`,
        [connectionId, this.instanceId],
      )
    ).rows[0];
    if (!existing) return { transitionedOffline: false };
    const identity = identityFromRow(existing);
    return withTransaction(this.poolProvider(), async (client) => {
      await lockIdentity(client, existing.project_id, identity);
      const removed = await client.query(
        `DELETE FROM presence_sessions WHERE connection_id = $1 AND instance_id = $2 RETURNING connection_id`,
        [connectionId, this.instanceId],
      );
      if (removed.rowCount !== 1) return { transitionedOffline: false };
      const stillOnline = await hasActiveSession(client, existing.project_id, identity);
      if (!stillOnline) await insertTransitionEvent(client, 'agent.offline', existing.project_id, identity);
      return { transitionedOffline: !stillOnline };
    });
  }

  async snapshot(projectId: string): Promise<PresenceSnapshotEntry[]> {
    const rows = (
      await this.poolProvider().query<SnapshotRow>(
        `SELECT project_id, account_id, max(account_name) AS account_name, api_key_id,
                agent_id, max(agent_name) AS agent_name, count(*)::int AS connection_count,
                min(connected_at) AS seen_at
           FROM presence_sessions
          WHERE project_id = $1 AND expires_at > now()
          GROUP BY project_id, account_id, api_key_id, agent_id
          ORDER BY max(account_name), max(agent_name) NULLS FIRST, account_id, api_key_id, agent_id NULLS FIRST`,
        [projectId],
      )
    ).rows;
    return rows.map((row) => {
      const identity = identityFromRow(row);
      return {
        ...identity,
        identityKey: presenceIdentityKey(projectId, identity),
        displayName: presenceDisplayName(identity),
        connectionCount: row.connection_count,
        seenAt: new Date(row.seen_at).toISOString(),
      };
    });
  }

  async cleanupExpired(limit = 500): Promise<PresenceCleanupResult> {
    const expiredIdentities = (
      await this.poolProvider().query<PresenceRow>(
        `SELECT project_id, account_id, max(account_name) AS account_name, api_key_id,
                agent_id, max(agent_name) AS agent_name, min(expires_at) AS expires_at
           FROM presence_sessions
          WHERE expires_at <= now()
          GROUP BY project_id, account_id, api_key_id, agent_id
          ORDER BY min(expires_at)
          LIMIT $1`,
        [limit],
      )
    ).rows;
    let deletedSessions = 0;
    let offlineTransitions = 0;
    for (const row of expiredIdentities) {
      const identity = identityFromRow(row);
      const result = await withTransaction(this.poolProvider(), async (client) => {
        await lockIdentity(client, row.project_id, identity);
        const removed = await client.query(
          `DELETE FROM presence_sessions
            WHERE project_id = $1 AND account_id = $2 AND api_key_id = $3
              AND agent_id IS NOT DISTINCT FROM $4::uuid AND expires_at <= now()`,
          identityParams(row.project_id, identity),
        );
        if (!removed.rowCount) return { deleted: 0, offline: false };
        const stillOnline = await hasActiveSession(client, row.project_id, identity);
        if (!stillOnline) await insertTransitionEvent(client, 'agent.offline', row.project_id, identity);
        return { deleted: removed.rowCount, offline: !stillOnline };
      });
      deletedSessions += result.deleted;
      if (result.offline) offlineTransitions += 1;
    }
    return { deletedSessions, offlineTransitions };
  }
}
