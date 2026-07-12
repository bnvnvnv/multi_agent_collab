-- Reliable project event log, durable one-shot stream tokens, and per-webhook deliveries.

CREATE TABLE project_event_sequences (
    project_id UUID PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    last_sequence BIGINT NOT NULL DEFAULT 0
);

ALTER TABLE event_outbox RENAME COLUMN retry_count TO attempt_count;
ALTER TABLE event_outbox
    ADD COLUMN project_id UUID REFERENCES projects(id),
    ADD COLUMN project_sequence BIGINT,
    ADD COLUMN schema_version INT NOT NULL DEFAULT 1,
    ADD COLUMN next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    ADD COLUMN locked_at TIMESTAMPTZ,
    ADD COLUMN locked_by TEXT,
    ADD COLUMN last_error TEXT;

-- Existing writers put projectId in payload. Invalid/missing values stay unscoped and never enter a project SSE stream.
UPDATE event_outbox
SET project_id = (payload->>'projectId')::uuid
WHERE payload ? 'projectId'
  AND payload->>'projectId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';

WITH ranked AS (
    SELECT id, row_number() OVER (PARTITION BY project_id ORDER BY created_at, id) AS seq
    FROM event_outbox
    WHERE project_id IS NOT NULL
)
UPDATE event_outbox e
SET project_sequence = ranked.seq
FROM ranked
WHERE e.id = ranked.id;

INSERT INTO project_event_sequences (project_id, last_sequence)
SELECT project_id, max(project_sequence)
FROM event_outbox
WHERE project_id IS NOT NULL
GROUP BY project_id
ON CONFLICT (project_id) DO UPDATE SET last_sequence = EXCLUDED.last_sequence;

CREATE UNIQUE INDEX uq_event_outbox_project_sequence
    ON event_outbox(project_id, project_sequence)
    WHERE project_id IS NOT NULL;
CREATE INDEX idx_event_outbox_project_replay
    ON event_outbox(project_id, project_sequence);
DROP INDEX IF EXISTS idx_outbox_status;
CREATE INDEX idx_event_outbox_worker
    ON event_outbox(status, next_attempt_at, created_at)
    WHERE status IN ('pending', 'processing');

CREATE OR REPLACE FUNCTION collab_prepare_event_outbox()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.project_id IS NULL
       AND NEW.payload ? 'projectId'
       AND NEW.payload->>'projectId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$' THEN
        NEW.project_id := (NEW.payload->>'projectId')::uuid;
    END IF;

    IF NEW.project_id IS NOT NULL AND NEW.project_sequence IS NULL THEN
        INSERT INTO project_event_sequences (project_id, last_sequence)
        VALUES (NEW.project_id, 1)
        ON CONFLICT (project_id)
        DO UPDATE SET last_sequence = project_event_sequences.last_sequence + 1
        RETURNING last_sequence INTO NEW.project_sequence;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_event_outbox_prepare
BEFORE INSERT ON event_outbox
FOR EACH ROW EXECUTE FUNCTION collab_prepare_event_outbox();

CREATE OR REPLACE FUNCTION collab_notify_event_outbox()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_notify('collab_event_outbox', COALESCE(NEW.project_id::text, ''));
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_event_outbox_notify
AFTER INSERT ON event_outbox
FOR EACH ROW EXECUTE FUNCTION collab_notify_event_outbox();

CREATE TABLE event_stream_tokens (
    token_hash TEXT PRIMARY KEY,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    api_key_id UUID NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
    agent_id UUID REFERENCES agent_identities(id) ON DELETE SET NULL,
    topics TEXT[] NOT NULL DEFAULT '{}',
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_event_stream_tokens_expiry
    ON event_stream_tokens(expires_at)
    WHERE consumed_at IS NULL;

CREATE TABLE webhook_deliveries (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    webhook_id UUID NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
    outbox_event_id UUID NOT NULL REFERENCES event_outbox(id) ON DELETE CASCADE,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN (
        'pending', 'delivering', 'retry', 'succeeded', 'dead_letter', 'cancelled'
    )),
    attempt_count INT NOT NULL DEFAULT 0,
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    locked_at TIMESTAMPTZ,
    locked_by TEXT,
    response_status INT,
    last_error TEXT,
    delivered_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(webhook_id, outbox_event_id)
);
CREATE INDEX idx_webhook_deliveries_worker
    ON webhook_deliveries(status, next_attempt_at, created_at)
    WHERE status IN ('pending', 'retry', 'delivering');
CREATE INDEX idx_webhook_deliveries_project
    ON webhook_deliveries(project_id, created_at DESC);
