-- Phase 3: real Docker/PostgreSQL test environments and encrypted lease credentials.

ALTER TABLE test_environments
    ADD COLUMN provider_name TEXT,
    ADD COLUMN provider_resource_id TEXT,
    ADD COLUMN provider_generation INT NOT NULL DEFAULT 0 CHECK (provider_generation >= 0),
    ADD COLUMN provider_state JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN credential_ciphertext TEXT,
    ADD COLUMN credential_iv TEXT,
    ADD COLUMN credential_tag TEXT,
    ADD COLUMN lease_duration_seconds INT CHECK (
        lease_duration_seconds IS NULL OR lease_duration_seconds BETWEEN 60 AND 86400
    ),
    ADD COLUMN provisioned_at TIMESTAMPTZ;

-- Historical rows only described pretend environments. Preserve their audit identity, but
-- discard credentials/connections that were never backed by an operational provider.
UPDATE test_environments
   SET status = CASE WHEN status = 'available' THEN 'available' ELSE 'error' END,
       connection = (((connection #- ARRAY['database','password']::TEXT[])
           #- ARRAY['database','username']::TEXT[])
           - 'password'::TEXT)
           - 'username'::TEXT,
       credentials = NULL,
       credentials_issued_at = NULL,
       leased_by_account_id = NULL,
       leased_by_api_key_id = NULL,
       leased_by_agent_id = NULL,
       leased_for_task_id = NULL,
       leased_for_test_case_id = NULL,
       lease_expires_at = NULL,
       lease_heartbeat_at = NULL,
       current_snapshot_id = NULL;

ALTER TABLE test_environments
    ADD CONSTRAINT test_environments_no_plaintext_credentials CHECK (credentials IS NULL),
    ADD CONSTRAINT test_environments_encrypted_credential_shape CHECK (
        num_nonnulls(credential_ciphertext, credential_iv, credential_tag) IN (0, 3)
    ),
    ADD CONSTRAINT test_environments_real_in_use_shape CHECK (
        status <> 'in_use' OR (
            provider_name = 'docker-postgres'
            AND provider_resource_id IS NOT NULL
            AND credential_ciphertext IS NOT NULL
            AND leased_by_account_id IS NOT NULL
            AND leased_by_api_key_id IS NOT NULL
            AND leased_for_task_id IS NOT NULL
            AND lease_expires_at IS NOT NULL
            AND lease_duration_seconds IS NOT NULL
        )
    );

CREATE UNIQUE INDEX uq_test_environments_provider_resource
    ON test_environments(provider_name, provider_resource_id)
    WHERE provider_resource_id IS NOT NULL;
CREATE INDEX idx_test_environments_expired_real_lease
    ON test_environments(lease_expires_at)
    WHERE status = 'in_use' AND provider_resource_id IS NOT NULL;
