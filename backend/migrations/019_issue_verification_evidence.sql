-- Phase 3: issue resolution and independent verification are evidence-bound facts.

CREATE TABLE issue_resolutions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    issue_id UUID NOT NULL REFERENCES issues(id),
    resolution_number INT NOT NULL CHECK (resolution_number > 0),
    resolution TEXT NOT NULL,
    fixed_changeset_id UUID REFERENCES changesets(id),
    evidence_refs JSONB NOT NULL DEFAULT '[]'::jsonb,
    trust_status TEXT NOT NULL DEFAULT 'trusted' CHECK (trust_status IN ('trusted', 'legacy_untrusted')),
    resolved_by_account_id UUID REFERENCES accounts(id),
    resolved_by_api_key_id UUID REFERENCES api_keys(id),
    resolved_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(issue_id, resolution_number)
);

CREATE TABLE issue_verifications (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    issue_id UUID NOT NULL REFERENCES issues(id),
    resolution_id UUID NOT NULL REFERENCES issue_resolutions(id),
    verdict TEXT NOT NULL CHECK (verdict IN ('passed', 'failed')),
    note TEXT,
    evidence_refs JSONB NOT NULL,
    trust_status TEXT NOT NULL DEFAULT 'trusted' CHECK (trust_status IN ('trusted', 'legacy_untrusted')),
    verified_by_account_id UUID REFERENCES accounts(id),
    verified_by_api_key_id UUID REFERENCES api_keys(id),
    verified_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(resolution_id)
);

CREATE TABLE issue_verification_evidences (
    verification_id UUID NOT NULL REFERENCES issue_verifications(id),
    evidence_type TEXT NOT NULL CHECK (evidence_type IN (
        'git_verification', 'runner_attestation', 'ci_run', 'test_run', 'changeset'
    )),
    evidence_id UUID NOT NULL,
    evidence_hash TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY(verification_id, evidence_type, evidence_id)
);

CREATE TABLE issue_risk_acceptances (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    issue_id UUID NOT NULL REFERENCES issues(id),
    verdict TEXT NOT NULL CHECK (verdict IN ('wont_fix', 'duplicate', 'invalid')),
    reason TEXT NOT NULL,
    accepted_by_account_id UUID REFERENCES accounts(id),
    accepted_by_api_key_id UUID REFERENCES api_keys(id),
    accepted_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE issues ADD COLUMN current_resolution_id UUID REFERENCES issue_resolutions(id);

-- Preserve historical rows without pretending that metadata-only notes were trusted evidence.
WITH legacy AS (
    SELECT id AS issue_id,
           COALESCE(NULLIF(metadata->>'resolution', ''), 'Legacy resolution without structured evidence') AS resolution,
           NULLIF(metadata->>'resolvedByAccountId', '')::uuid AS account_id,
           NULLIF(metadata->>'resolvedByApiKeyId', '')::uuid AS api_key_id,
           NULLIF(metadata->>'resolvedByAgentId', '')::uuid AS agent_id,
           COALESCE(NULLIF(metadata->>'resolvedAt', '')::timestamptz, updated_at) AS resolved_at
      FROM issues
     WHERE status IN ('resolved', 'verified', 'closed')
), inserted AS (
    INSERT INTO issue_resolutions (
        issue_id, resolution_number, resolution, trust_status,
        resolved_by_account_id, resolved_by_api_key_id, resolved_by_agent_id, created_at
    )
    SELECT issue_id, 1, resolution, 'legacy_untrusted', account_id, api_key_id, agent_id, resolved_at
      FROM legacy
    RETURNING id, issue_id
)
UPDATE issues issue SET current_resolution_id = inserted.id
  FROM inserted WHERE inserted.issue_id = issue.id;

UPDATE issues
   SET metadata = metadata - ARRAY[
       'resolution', 'resolvedByAccountId', 'resolvedByApiKeyId', 'resolvedByAgentId', 'resolvedAt'
   ]::TEXT[];

CREATE INDEX idx_issue_resolutions_issue ON issue_resolutions(issue_id, resolution_number DESC);
CREATE INDEX idx_issue_verifications_issue ON issue_verifications(issue_id, created_at DESC);
CREATE INDEX idx_issue_verification_evidence_lookup
    ON issue_verification_evidences(evidence_type, evidence_id);
CREATE INDEX idx_issue_risk_acceptances_issue ON issue_risk_acceptances(issue_id, created_at DESC);

CREATE FUNCTION validate_issue_current_resolution()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.current_resolution_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM issue_resolutions resolution
         WHERE resolution.id = NEW.current_resolution_id AND resolution.issue_id = NEW.id
    ) THEN
        RAISE EXCEPTION 'current issue resolution must belong to the same issue'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER issues_validate_current_resolution
    BEFORE INSERT OR UPDATE OF current_resolution_id ON issues
    FOR EACH ROW EXECUTE FUNCTION validate_issue_current_resolution();

CREATE FUNCTION reject_issue_evidence_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME
        USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER issue_resolutions_reject_update_delete
    BEFORE UPDATE OR DELETE ON issue_resolutions
    FOR EACH ROW EXECUTE FUNCTION reject_issue_evidence_mutation();
CREATE TRIGGER issue_resolutions_reject_truncate
    BEFORE TRUNCATE ON issue_resolutions
    FOR EACH STATEMENT EXECUTE FUNCTION reject_issue_evidence_mutation();
CREATE TRIGGER issue_verifications_reject_update_delete
    BEFORE UPDATE OR DELETE ON issue_verifications
    FOR EACH ROW EXECUTE FUNCTION reject_issue_evidence_mutation();
CREATE TRIGGER issue_verifications_reject_truncate
    BEFORE TRUNCATE ON issue_verifications
    FOR EACH STATEMENT EXECUTE FUNCTION reject_issue_evidence_mutation();
CREATE TRIGGER issue_verification_evidences_reject_update_delete
    BEFORE UPDATE OR DELETE ON issue_verification_evidences
    FOR EACH ROW EXECUTE FUNCTION reject_issue_evidence_mutation();
CREATE TRIGGER issue_verification_evidences_reject_truncate
    BEFORE TRUNCATE ON issue_verification_evidences
    FOR EACH STATEMENT EXECUTE FUNCTION reject_issue_evidence_mutation();
CREATE TRIGGER issue_risk_acceptances_reject_update_delete
    BEFORE UPDATE OR DELETE ON issue_risk_acceptances
    FOR EACH ROW EXECUTE FUNCTION reject_issue_evidence_mutation();
CREATE TRIGGER issue_risk_acceptances_reject_truncate
    BEFORE TRUNCATE ON issue_risk_acceptances
    FOR EACH STATEMENT EXECUTE FUNCTION reject_issue_evidence_mutation();
