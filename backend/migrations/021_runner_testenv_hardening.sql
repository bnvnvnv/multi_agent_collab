-- Phase 3 hardening: recoverable TestEnvironment operations and revocable Runner trust.

CREATE TABLE test_environment_operations (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    environment_id UUID NOT NULL REFERENCES test_environments(id),
    project_id UUID NOT NULL REFERENCES projects(id),
    operation_type TEXT NOT NULL CHECK (operation_type IN ('provision','apply_snapshot','release','recycle')),
    status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running','succeeded','failed')),
    generation INT NOT NULL CHECK (generation >= 1),
    snapshot_id UUID REFERENCES test_data_snapshots(id),
    lease_token_hash TEXT NOT NULL CHECK (lease_token_hash ~ '^sha256:[0-9a-f]{64}$'),
    lease_expires_at TIMESTAMPTZ NOT NULL,
    idempotency_subject TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    request_hash TEXT NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'),
    request_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    response_json JSONB,
    provider_resource_id TEXT,
    requested_by_account_id UUID REFERENCES accounts(id),
    requested_by_api_key_id UUID REFERENCES api_keys(id),
    requested_by_agent_id UUID REFERENCES agent_identities(id),
    error_code TEXT,
    error_details JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ,
    UNIQUE(idempotency_subject, idempotency_key, operation_type)
);

CREATE UNIQUE INDEX uq_test_environment_active_operation
    ON test_environment_operations(environment_id)
    WHERE status = 'running';
CREATE INDEX idx_test_environment_operations_recovery
    ON test_environment_operations(lease_expires_at, environment_id)
    WHERE status = 'running';

ALTER TABLE runner_jobs
    ADD COLUMN expected_snapshot_id UUID REFERENCES test_data_snapshots(id),
    ADD COLUMN expected_check_names TEXT[] NOT NULL DEFAULT '{}';

-- Legacy acceptance jobs were allowed to omit an environment. They remain audit evidence once
-- completed; unfinished jobs are cancelled and must be regenerated against a managed environment.
UPDATE runner_jobs
   SET status = 'cancelled', cancelled_at = COALESCE(cancelled_at, now())
 WHERE job_type = 'acceptance' AND status IN ('queued','claimed')
   AND (environment_id IS NULL OR environment_generation IS NULL);

ALTER TABLE runner_jobs ADD CONSTRAINT runner_acceptance_environment_shape CHECK (
    job_type <> 'acceptance' OR status IN ('completed','expired','cancelled') OR (
        environment_id IS NOT NULL
        AND environment_generation IS NOT NULL
        AND expected_snapshot_id IS NOT NULL
        AND cardinality(expected_check_names) > 0
    )
);

CREATE OR REPLACE FUNCTION protect_runner_job_spec()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.project_id IS DISTINCT FROM OLD.project_id
       OR NEW.job_type IS DISTINCT FROM OLD.job_type
       OR NEW.changeset_id IS DISTINCT FROM OLD.changeset_id
       OR NEW.task_id IS DISTINCT FROM OLD.task_id
       OR NEW.test_case_id IS DISTINCT FROM OLD.test_case_id
       OR NEW.commit_sha IS DISTINCT FROM OLD.commit_sha
       OR NEW.environment_id IS DISTINCT FROM OLD.environment_id
       OR NEW.environment_generation IS DISTINCT FROM OLD.environment_generation
       OR NEW.expected_snapshot_id IS DISTINCT FROM OLD.expected_snapshot_id
       OR NEW.expected_check_names IS DISTINCT FROM OLD.expected_check_names
       OR NEW.policy_json IS DISTINCT FROM OLD.policy_json
       OR NEW.spec_json IS DISTINCT FROM OLD.spec_json
       OR NEW.spec_digest IS DISTINCT FROM OLD.spec_digest THEN
        RAISE EXCEPTION 'runner job execution spec is immutable'
            USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TABLE runner_job_credential_issuances (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    job_id UUID NOT NULL REFERENCES runner_jobs(id),
    runner_id UUID NOT NULL REFERENCES trusted_runners(id),
    claim_attempt INT NOT NULL CHECK (claim_attempt >= 1),
    nonce_hash TEXT NOT NULL CHECK (nonce_hash ~ '^sha256:[0-9a-f]{64}$'),
    environment_id UUID NOT NULL REFERENCES test_environments(id),
    environment_generation INT NOT NULL CHECK (environment_generation >= 1),
    job_lease_expires_at TIMESTAMPTZ NOT NULL,
    environment_lease_expires_at TIMESTAMPTZ NOT NULL,
    issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(job_id, claim_attempt)
);

CREATE TRIGGER runner_job_credentials_reject_update_delete
    BEFORE UPDATE OR DELETE ON runner_job_credential_issuances
    FOR EACH ROW EXECUTE FUNCTION reject_workflow_revision_mutation();
CREATE TRIGGER runner_job_credentials_reject_truncate
    BEFORE TRUNCATE ON runner_job_credential_issuances
    FOR EACH STATEMENT EXECUTE FUNCTION reject_workflow_revision_mutation();

CREATE TABLE runner_attestation_trust_revocations (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    attestation_id UUID NOT NULL UNIQUE REFERENCES runner_attestations(id),
    reason TEXT NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 2000),
    revoked_by_account_id UUID NOT NULL REFERENCES accounts(id),
    revoked_by_api_key_id UUID NOT NULL REFERENCES api_keys(id),
    revoked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TRIGGER runner_attestation_revocations_reject_update_delete
    BEFORE UPDATE OR DELETE ON runner_attestation_trust_revocations
    FOR EACH ROW EXECUTE FUNCTION reject_workflow_revision_mutation();
CREATE TRIGGER runner_attestation_revocations_reject_truncate
    BEFORE TRUNCATE ON runner_attestation_trust_revocations
    FOR EACH STATEMENT EXECUTE FUNCTION reject_workflow_revision_mutation();

CREATE INDEX idx_runner_attestation_revocations_attestation
    ON runner_attestation_trust_revocations(attestation_id);
