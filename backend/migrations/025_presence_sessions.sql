-- Distributed SSE presence leases. The database, not an API process, is the source of truth.

CREATE TABLE presence_sessions (
    connection_id UUID NOT NULL,
    instance_id TEXT NOT NULL,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    api_key_id UUID NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
    agent_id UUID REFERENCES agent_identities(id) ON DELETE CASCADE,
    account_name TEXT NOT NULL,
    agent_name TEXT,
    connected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    PRIMARY KEY (connection_id, instance_id),
    CHECK (btrim(instance_id) <> ''),
    CHECK (btrim(account_name) <> ''),
    CHECK (expires_at > heartbeat_at)
);

CREATE INDEX idx_presence_sessions_expiry
    ON presence_sessions(expires_at);
CREATE INDEX idx_presence_sessions_project_identity
    ON presence_sessions(project_id, account_id, api_key_id, agent_id, expires_at);
CREATE INDEX idx_presence_sessions_instance
    ON presence_sessions(instance_id, expires_at);
