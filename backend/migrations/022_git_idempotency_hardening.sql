-- Phase 3 hardening: trusted Git baselines and idempotent external verification work.

ALTER TABLE idempotency_records
    ALTER COLUMN response_snapshot DROP NOT NULL,
    ADD COLUMN state TEXT NOT NULL DEFAULT 'completed' CHECK (
        state IN ('in_progress', 'completed')
    ),
    ADD COLUMN work_token UUID,
    ADD COLUMN work_lease_expires_at TIMESTAMPTZ,
    ADD COLUMN external_snapshot JSONB;

ALTER TABLE idempotency_records
    ADD CONSTRAINT idempotency_records_state_shape_check CHECK (
        (state = 'completed' AND response_snapshot IS NOT NULL
            AND work_token IS NULL AND work_lease_expires_at IS NULL)
        OR
        (state = 'in_progress' AND response_snapshot IS NULL
            AND work_token IS NOT NULL AND work_lease_expires_at IS NOT NULL)
    );

CREATE INDEX idx_idempotency_external_work_lease
    ON idempotency_records(work_lease_expires_at)
    WHERE state = 'in_progress';

ALTER TABLE git_verifications
    ADD COLUMN target_ref_name TEXT,
    ADD COLUMN target_ref_commit_sha TEXT,
    ADD COLUMN baseline_policy TEXT CHECK (
        baseline_policy IN ('target_ref_merge_base', 'legacy_untrusted')
    ),
    ADD COLUMN idempotency_record_id UUID UNIQUE
        REFERENCES idempotency_records(id) ON DELETE SET NULL;

-- Rows verified before this migration used a submitter-selected base and cannot be promoted to
-- trusted target-ref evidence retroactively.
DROP TRIGGER git_verifications_protect_update_delete ON git_verifications;
UPDATE git_verifications
   SET status = 'legacy_untrusted',
       error_code = COALESCE(error_code, 'UNTRUSTED_CLIENT_BASELINE'),
       error_message = COALESCE(error_message, 'Verification predates server-derived target baseline')
 WHERE status = 'verified';

UPDATE git_verifications
   SET target_ref_name = CASE
         WHEN status = 'legacy_untrusted' THEN 'legacy/unknown'
         ELSE ref_name
       END,
       target_ref_commit_sha = CASE
         WHEN status = 'verified' THEN base_commit_sha
         ELSE NULL
       END,
       baseline_policy = CASE
         WHEN status = 'legacy_untrusted' THEN 'legacy_untrusted'
         ELSE 'target_ref_merge_base'
       END;

ALTER TABLE git_verifications
    ALTER COLUMN target_ref_name SET NOT NULL,
    ALTER COLUMN baseline_policy SET NOT NULL;

ALTER TABLE git_verifications DROP CONSTRAINT git_verifications_terminal_shape_check;
ALTER TABLE git_verifications ADD CONSTRAINT git_verifications_terminal_shape_check CHECK (
    (status = 'pending' AND completed_at IS NULL)
    OR (status = 'verified' AND completed_at IS NOT NULL
        AND base_commit_sha IS NOT NULL
        AND head_commit_sha IS NOT NULL
        AND tree_sha IS NOT NULL
        AND diff_hash IS NOT NULL
        AND target_ref_commit_sha IS NOT NULL
        AND baseline_policy = 'target_ref_merge_base'
        AND error_code IS NULL AND error_message IS NULL)
    OR (status = 'failed' AND completed_at IS NOT NULL AND error_code IS NOT NULL)
    OR (status = 'legacy_untrusted' AND completed_at IS NOT NULL
        AND baseline_policy = 'legacy_untrusted')
);

CREATE INDEX idx_git_verifications_target_ref
    ON git_verifications(repository_id, target_ref_name, target_ref_commit_sha)
    WHERE status = 'verified';

CREATE OR REPLACE FUNCTION reject_git_verification_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF OLD.status = 'pending' AND NEW.status IN ('verified', 'failed')
       AND NEW.repository_id = OLD.repository_id
       AND NEW.ref_name = OLD.ref_name
       AND NEW.target_ref_name = OLD.target_ref_name
       AND NEW.baseline_policy = OLD.baseline_policy
       AND NEW.requested_base_commit_sha IS NOT DISTINCT FROM OLD.requested_base_commit_sha
       AND NEW.requested_head_commit_sha = OLD.requested_head_commit_sha
       AND NEW.idempotency_record_id IS NOT DISTINCT FROM OLD.idempotency_record_id THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'git verification is immutable after completion'
        USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER git_verifications_protect_update_delete
    BEFORE UPDATE OR DELETE ON git_verifications
    FOR EACH ROW EXECUTE FUNCTION reject_git_verification_mutation();
