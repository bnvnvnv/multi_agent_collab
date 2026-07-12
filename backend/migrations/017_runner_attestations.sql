-- Phase 3: trusted Runner principals, leased jobs, and signed execution attestations.

CREATE TABLE trusted_runners (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    account_id UUID NOT NULL REFERENCES accounts(id),
    name TEXT NOT NULL,
    normalized_name TEXT GENERATED ALWAYS AS (lower(btrim(name))) STORED,
    capabilities TEXT[] NOT NULL DEFAULT ARRAY['ci','acceptance']::TEXT[]
        CHECK (capabilities <@ ARRAY['ci','acceptance']::TEXT[] AND cardinality(capabilities) > 0),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
    created_by_account_id UUID NOT NULL REFERENCES accounts(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX uq_trusted_runners_project_active_name
    ON trusted_runners(project_id, normalized_name) WHERE status = 'active';
CREATE INDEX idx_trusted_runners_account ON trusted_runners(account_id, project_id);

CREATE TABLE runner_signing_keys (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    runner_id UUID NOT NULL REFERENCES trusted_runners(id),
    key_id TEXT NOT NULL,
    algorithm TEXT NOT NULL DEFAULT 'Ed25519' CHECK (algorithm = 'Ed25519'),
    public_key_pem TEXT NOT NULL,
    fingerprint TEXT NOT NULL UNIQUE CHECK (fingerprint ~ '^sha256:[0-9a-f]{64}$'),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
    valid_from TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ,
    UNIQUE(runner_id, key_id)
);
CREATE INDEX idx_runner_signing_keys_active
    ON runner_signing_keys(runner_id, valid_from, expires_at) WHERE status = 'active';

ALTER TABLE api_keys ADD COLUMN bound_runner_id UUID REFERENCES trusted_runners(id);
ALTER TABLE api_keys ADD CONSTRAINT api_keys_single_machine_principal_check
    CHECK (num_nonnulls(bound_agent_id, bound_runner_id) <= 1);
CREATE INDEX idx_api_keys_bound_runner ON api_keys(bound_runner_id) WHERE bound_runner_id IS NOT NULL;

CREATE TABLE runner_jobs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    job_type TEXT NOT NULL CHECK (job_type IN ('ci','acceptance')),
    changeset_id UUID NOT NULL REFERENCES changesets(id),
    task_id UUID NOT NULL REFERENCES tasks(id),
    test_case_id UUID REFERENCES test_cases(id),
    commit_sha TEXT NOT NULL,
    environment_id UUID REFERENCES test_environments(id),
    environment_generation INT,
    policy_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    spec_json JSONB NOT NULL,
    spec_digest TEXT NOT NULL CHECK (spec_digest ~ '^sha256:[0-9a-f]{64}$'),
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN (
        'queued','claimed','completed','expired','cancelled'
    )),
    nonce_hash TEXT CHECK (nonce_hash IS NULL OR nonce_hash ~ '^sha256:[0-9a-f]{64}$'),
    claimed_by_runner_id UUID REFERENCES trusted_runners(id),
    claim_attempt INT NOT NULL DEFAULT 0,
    claimed_at TIMESTAMPTZ,
    heartbeat_at TIMESTAMPTZ,
    lease_expires_at TIMESTAMPTZ,
    result_status TEXT CHECK (result_status IN ('passed','failed')),
    attestation_id UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ,
    cancelled_at TIMESTAMPTZ,
    CHECK ((job_type = 'ci' AND test_case_id IS NULL) OR (job_type = 'acceptance' AND test_case_id IS NOT NULL)),
    CHECK (
        (status = 'queued' AND claimed_by_runner_id IS NULL AND nonce_hash IS NULL AND lease_expires_at IS NULL)
        OR (status = 'claimed' AND claimed_by_runner_id IS NOT NULL AND nonce_hash IS NOT NULL AND lease_expires_at IS NOT NULL)
        OR status IN ('completed','expired','cancelled')
    )
);
CREATE UNIQUE INDEX uq_runner_jobs_spec
    ON runner_jobs(job_type, changeset_id, COALESCE(test_case_id, '00000000-0000-0000-0000-000000000000'::uuid), spec_digest);
CREATE INDEX idx_runner_jobs_claimable ON runner_jobs(job_type, created_at) WHERE status = 'queued';
CREATE INDEX idx_runner_jobs_lease ON runner_jobs(lease_expires_at) WHERE status = 'claimed';

CREATE FUNCTION protect_runner_job_spec()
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
       OR NEW.policy_json IS DISTINCT FROM OLD.policy_json
       OR NEW.spec_json IS DISTINCT FROM OLD.spec_json
       OR NEW.spec_digest IS DISTINCT FROM OLD.spec_digest THEN
        RAISE EXCEPTION 'runner job execution spec is immutable'
            USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER runner_jobs_protect_spec
    BEFORE UPDATE ON runner_jobs
    FOR EACH ROW EXECUTE FUNCTION protect_runner_job_spec();

CREATE TABLE runner_attestations (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    job_id UUID NOT NULL UNIQUE REFERENCES runner_jobs(id),
    runner_id UUID NOT NULL REFERENCES trusted_runners(id),
    signing_key_id UUID NOT NULL REFERENCES runner_signing_keys(id),
    status TEXT NOT NULL DEFAULT 'verified' CHECK (status = 'verified'),
    payload_json JSONB NOT NULL,
    payload_hash TEXT NOT NULL UNIQUE CHECK (payload_hash ~ '^sha256:[0-9a-f]{64}$'),
    signature_base64 TEXT NOT NULL,
    verified_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(signing_key_id, signature_base64)
);

CREATE TRIGGER runner_attestations_reject_update_delete
    BEFORE UPDATE OR DELETE ON runner_attestations
    FOR EACH ROW EXECUTE FUNCTION reject_workflow_revision_mutation();
CREATE TRIGGER runner_attestations_reject_truncate
    BEFORE TRUNCATE ON runner_attestations
    FOR EACH STATEMENT EXECUTE FUNCTION reject_workflow_revision_mutation();

ALTER TABLE runner_jobs
    ADD CONSTRAINT fk_runner_jobs_attestation FOREIGN KEY (attestation_id) REFERENCES runner_attestations(id);

ALTER TABLE ci_runs
    ADD COLUMN attestation_id UUID UNIQUE REFERENCES runner_attestations(id),
    ADD COLUMN trust_status TEXT NOT NULL DEFAULT 'legacy_untrusted'
        CHECK (trust_status IN ('verified','legacy_untrusted'));
UPDATE ci_runs SET trust_status = 'legacy_untrusted';

ALTER TABLE test_runs
    ADD COLUMN attestation_id UUID UNIQUE REFERENCES runner_attestations(id),
    ADD COLUMN trust_status TEXT NOT NULL DEFAULT 'legacy_untrusted'
        CHECK (trust_status IN ('verified','legacy_untrusted'));
UPDATE test_runs SET trust_status = 'legacy_untrusted';

CREATE INDEX idx_ci_runs_verified_changeset
    ON ci_runs(changeset_id, created_at DESC) WHERE trust_status = 'verified';
CREATE INDEX idx_test_runs_verified_attestation
    ON test_runs(test_case_id, changeset_id, executed_at DESC) WHERE trust_status = 'verified';
