-- Phase 1: transactional audit trail, append-only protection, and public idempotency recovery.

ALTER TABLE audit_logs
    ADD COLUMN idempotency_key TEXT,
    ADD COLUMN request_method TEXT,
    ADD COLUMN request_path TEXT,
    ADD COLUMN timeline_event_id UUID REFERENCES timeline_events(id),
    ADD COLUMN metadata JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE UNIQUE INDEX uq_audit_timeline_event
    ON audit_logs(timeline_event_id)
    WHERE timeline_event_id IS NOT NULL;
CREATE INDEX idx_audit_project_created
    ON audit_logs(project_id, created_at DESC);
CREATE INDEX idx_audit_request
    ON audit_logs(request_id)
    WHERE request_id IS NOT NULL;

CREATE OR REPLACE FUNCTION reject_audit_log_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'audit_logs is append-only'
        USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER audit_logs_reject_update_delete
    BEFORE UPDATE OR DELETE ON audit_logs
    FOR EACH STATEMENT EXECUTE FUNCTION reject_audit_log_mutation();
CREATE TRIGGER audit_logs_reject_truncate
    BEFORE TRUNCATE ON audit_logs
    FOR EACH STATEMENT EXECUTE FUNCTION reject_audit_log_mutation();

ALTER TABLE idempotency_records
    DROP CONSTRAINT IF EXISTS idempotency_records_account_id_idempotency_key_scope_key,
    ALTER COLUMN account_id DROP NOT NULL,
    ADD COLUMN subject_key TEXT,
    ADD COLUMN response_secret_ciphertext TEXT,
    ADD COLUMN response_secret_key_id TEXT,
    ADD COLUMN response_secret_expires_at TIMESTAMPTZ,
    ADD CONSTRAINT idempotency_records_actor_check
        CHECK (account_id IS NOT NULL OR subject_key IS NOT NULL);

CREATE UNIQUE INDEX uq_idempotency_account
    ON idempotency_records(account_id, idempotency_key, scope)
    WHERE account_id IS NOT NULL;
CREATE UNIQUE INDEX uq_idempotency_public_subject
    ON idempotency_records(subject_key, idempotency_key, scope)
    WHERE account_id IS NULL;

DO $$
DECLARE
    duplicate_names TEXT;
BEGIN
    SELECT string_agg(display_name, ', ' ORDER BY display_name)
      INTO duplicate_names
      FROM (
        SELECT display_name
          FROM accounts
         GROUP BY display_name
        HAVING count(*) > 1
      ) duplicates;
    IF duplicate_names IS NOT NULL THEN
        RAISE EXCEPTION 'cannot enforce unique account display names; resolve duplicates first: %', duplicate_names;
    END IF;
END;
$$;

CREATE UNIQUE INDEX uq_accounts_display_name ON accounts(display_name);
