-- Versioned Review remediation: a newer immutable Revision and its independent approved Review
-- form the trusted resolution/verification evidence for earlier review Issues.

ALTER TABLE issue_verification_evidences
    DROP CONSTRAINT issue_verification_evidences_evidence_type_check;
ALTER TABLE issue_verification_evidences
    ADD CONSTRAINT issue_verification_evidences_evidence_type_check CHECK (evidence_type IN (
        'git_verification', 'runner_attestation', 'ci_run', 'test_run', 'changeset', 'review'
    ));

CREATE TABLE review_round_issue_remediations (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    review_round_id UUID NOT NULL REFERENCES review_rounds(id),
    issue_id UUID NOT NULL REFERENCES issues(id),
    source_review_id UUID NOT NULL REFERENCES reviews(id),
    target_type TEXT NOT NULL CHECK (target_type IN ('requirement','design_doc','contract','task')),
    target_id UUID NOT NULL,
    source_revision_id UUID NOT NULL,
    remediation_revision_id UUID NOT NULL,
    remediation_revision_number INT NOT NULL CHECK (remediation_revision_number > 0),
    remediation_content_hash TEXT NOT NULL CHECK (remediation_content_hash ~ '^sha256:[0-9a-f]{64}$'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(review_round_id, issue_id)
);

CREATE INDEX idx_review_round_issue_remediations_issue
    ON review_round_issue_remediations(issue_id, created_at DESC);
CREATE INDEX idx_review_round_issue_remediations_round
    ON review_round_issue_remediations(review_round_id, issue_id);

CREATE FUNCTION validate_review_round_issue_remediation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    revision_hash TEXT;
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM review_rounds remediation_round
          JOIN issues issue ON issue.id = NEW.issue_id
          JOIN reviews source_review ON source_review.id = NEW.source_review_id
          JOIN review_rounds source_round ON source_round.id = source_review.review_round_id
         WHERE remediation_round.id = NEW.review_round_id
           AND remediation_round.project_id = NEW.project_id
           AND remediation_round.target_type = NEW.target_type
           AND remediation_round.target_id = NEW.target_id
           AND remediation_round.revision_id = NEW.remediation_revision_id
           AND remediation_round.revision_number = NEW.remediation_revision_number
           AND remediation_round.status = 'open'
           AND issue.project_id = NEW.project_id
           AND issue.source_type = 'review'
           AND issue.source_id = NEW.source_review_id
           AND issue.status IN ('open','fixing')
           AND source_review.project_id = NEW.project_id
           AND source_review.target_type = NEW.target_type
           AND source_review.target_id = NEW.target_id
           AND source_review.status IN ('changes_requested','rejected')
           AND source_review.target_version < NEW.remediation_revision_number
           AND source_round.revision_id = NEW.source_revision_id
           AND EXISTS (
               SELECT 1 FROM issue_links target_link
                WHERE target_link.issue_id = issue.id AND target_link.deleted_at IS NULL
                  AND target_link.target_type = NEW.target_type AND target_link.target_id = NEW.target_id
           )
    ) THEN
        RAISE EXCEPTION 'review remediation does not match its project, target, revisions, or open issue'
            USING ERRCODE = '23514';
    END IF;

    CASE NEW.target_type
        WHEN 'requirement' THEN
            SELECT content_hash INTO revision_hash FROM requirement_versions
             WHERE id = NEW.remediation_revision_id AND requirement_id = NEW.target_id
               AND version = NEW.remediation_revision_number;
        WHEN 'design_doc' THEN
            SELECT content_hash INTO revision_hash FROM design_versions
             WHERE id = NEW.remediation_revision_id AND design_doc_id = NEW.target_id
               AND version = NEW.remediation_revision_number;
        WHEN 'contract' THEN
            SELECT content_hash INTO revision_hash FROM contract_versions
             WHERE id = NEW.remediation_revision_id AND contract_id = NEW.target_id
               AND version = NEW.remediation_revision_number;
        WHEN 'task' THEN
            SELECT content_hash INTO revision_hash FROM task_versions
             WHERE id = NEW.remediation_revision_id AND task_id = NEW.target_id
               AND version = NEW.remediation_revision_number;
    END CASE;
    IF revision_hash IS NULL OR revision_hash <> NEW.remediation_content_hash THEN
        RAISE EXCEPTION 'review remediation revision hash mismatch' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER review_round_issue_remediations_validate
    BEFORE INSERT ON review_round_issue_remediations
    FOR EACH ROW EXECUTE FUNCTION validate_review_round_issue_remediation();
CREATE TRIGGER review_round_issue_remediations_reject_update_delete
    BEFORE UPDATE OR DELETE ON review_round_issue_remediations
    FOR EACH ROW EXECUTE FUNCTION reject_issue_evidence_mutation();
CREATE TRIGGER review_round_issue_remediations_reject_truncate
    BEFORE TRUNCATE ON review_round_issue_remediations
    FOR EACH STATEMENT EXECUTE FUNCTION reject_issue_evidence_mutation();
