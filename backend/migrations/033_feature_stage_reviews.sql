-- Truthful adversarial review rounds for the visible Feature workflow stages.
-- Synthetic canvas node ids remain a projection concern: every round targets a real Feature id.

CREATE TABLE feature_stage_revisions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    feature_id UUID NOT NULL REFERENCES features(id),
    stage TEXT NOT NULL CHECK (stage IN (
        'feature', 'design', 'development', 'verification', 'acceptance'
    )),
    revision_number INT NOT NULL CHECK (revision_number > 0),
    basis_review_round_id UUID REFERENCES review_rounds(id),
    snapshot_json JSONB NOT NULL,
    evidence_hash TEXT NOT NULL CHECK (evidence_hash ~ '^sha256:[0-9a-f]{64}$'),
    content_hash TEXT NOT NULL CHECK (content_hash ~ '^sha256:[0-9a-f]{64}$'),
    created_by_account_id UUID NOT NULL REFERENCES accounts(id),
    created_by_api_key_id UUID NOT NULL REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT feature_stage_revisions_basis_check CHECK (
        (stage = 'feature' AND basis_review_round_id IS NULL)
        OR (stage <> 'feature' AND basis_review_round_id IS NOT NULL)
    ),
    UNIQUE(feature_id, stage, revision_number)
);

CREATE FUNCTION validate_feature_stage_revision_project()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM features feature
         WHERE feature.id = NEW.feature_id
           AND feature.project_id = NEW.project_id
           AND feature.deleted_at IS NULL
    ) THEN
        RAISE EXCEPTION 'feature stage revision feature does not belong to project'
            USING ERRCODE = '23503';
    END IF;
    IF NEW.stage <> 'feature' AND NOT EXISTS (
        SELECT 1 FROM review_rounds basis
         WHERE basis.id = NEW.basis_review_round_id
           AND basis.project_id = NEW.project_id
           AND basis.target_type = 'feature'
           AND basis.target_id = NEW.feature_id
           AND basis.target_stage = CASE NEW.stage
               WHEN 'design' THEN 'feature'
               WHEN 'development' THEN 'design'
               WHEN 'verification' THEN 'development'
               WHEN 'acceptance' THEN 'verification'
           END
           AND basis.status = 'approved'
    ) THEN
        RAISE EXCEPTION 'feature stage revision basis is not the approved predecessor round'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER feature_stage_revisions_validate_project
    BEFORE INSERT ON feature_stage_revisions
    FOR EACH ROW EXECUTE FUNCTION validate_feature_stage_revision_project();
CREATE TRIGGER feature_stage_revisions_set_content_hash
    BEFORE INSERT ON feature_stage_revisions
    FOR EACH ROW EXECUTE FUNCTION set_workflow_revision_content_hash();
CREATE TRIGGER feature_stage_revisions_reject_mutation
    BEFORE UPDATE OR DELETE OR TRUNCATE ON feature_stage_revisions
    FOR EACH STATEMENT EXECUTE FUNCTION reject_workflow_revision_mutation();

CREATE INDEX idx_feature_stage_revisions_feature_stage
    ON feature_stage_revisions(feature_id, stage, revision_number DESC);
CREATE INDEX idx_feature_stage_revisions_project_created
    ON feature_stage_revisions(project_id, created_at DESC);

ALTER TABLE review_rounds ADD COLUMN target_stage TEXT;
ALTER TABLE review_rounds DROP CONSTRAINT IF EXISTS review_rounds_target_type_check;
ALTER TABLE review_rounds
    ADD CONSTRAINT review_rounds_target_type_check CHECK (target_type IN (
        'requirement', 'feature', 'design_doc', 'contract', 'task', 'changeset'
    )),
    ADD CONSTRAINT review_rounds_target_stage_check CHECK (
        (target_type = 'feature' AND target_stage IN (
            'feature', 'design', 'development', 'verification', 'acceptance'
        ))
        OR (target_type <> 'feature' AND target_stage IS NULL)
    );

ALTER TABLE review_rounds
    DROP CONSTRAINT IF EXISTS review_rounds_target_type_target_id_round_number_key;
DROP INDEX IF EXISTS uq_review_rounds_open_target;
DROP INDEX IF EXISTS idx_review_rounds_revision;
CREATE UNIQUE INDEX uq_review_rounds_target_stage_round
    ON review_rounds(target_type, target_id, COALESCE(target_stage, ''), round_number);
CREATE UNIQUE INDEX uq_review_rounds_open_target_stage
    ON review_rounds(target_type, target_id, COALESCE(target_stage, ''))
    WHERE status = 'open';
CREATE INDEX idx_review_rounds_revision
    ON review_rounds(target_type, target_id, COALESCE(target_stage, ''), revision_number);

CREATE OR REPLACE FUNCTION validate_review_round_revision()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    revision_matches BOOLEAN := false;
BEGIN
    CASE NEW.target_type
        WHEN 'requirement' THEN
            SELECT true INTO revision_matches
              FROM requirement_versions revision
              JOIN requirements target ON target.id = revision.requirement_id
             WHERE revision.id = NEW.revision_id
               AND revision.requirement_id = NEW.target_id
               AND revision.version = NEW.revision_number
               AND target.project_id = NEW.project_id;
        WHEN 'design_doc' THEN
            SELECT true INTO revision_matches
              FROM design_versions revision
              JOIN design_docs target ON target.id = revision.design_doc_id
             WHERE revision.id = NEW.revision_id
               AND revision.design_doc_id = NEW.target_id
               AND revision.version = NEW.revision_number
               AND target.project_id = NEW.project_id;
        WHEN 'contract' THEN
            SELECT true INTO revision_matches
              FROM contract_versions revision
              JOIN contracts target ON target.id = revision.contract_id
             WHERE revision.id = NEW.revision_id
               AND revision.contract_id = NEW.target_id
               AND revision.version = NEW.revision_number
               AND target.project_id = NEW.project_id;
        WHEN 'task' THEN
            SELECT true INTO revision_matches
              FROM task_versions revision
              JOIN tasks target ON target.id = revision.task_id
             WHERE revision.id = NEW.revision_id
               AND revision.task_id = NEW.target_id
               AND revision.version = NEW.revision_number
               AND target.project_id = NEW.project_id;
        WHEN 'changeset' THEN
            SELECT true INTO revision_matches
              FROM changesets target
             WHERE target.id = NEW.target_id
               AND NEW.revision_id = target.id
               AND NEW.revision_number = 1
               AND target.project_id = NEW.project_id;
        WHEN 'feature' THEN
            SELECT true INTO revision_matches
              FROM feature_stage_revisions revision
              JOIN features target ON target.id = revision.feature_id
             WHERE revision.id = NEW.revision_id
               AND revision.feature_id = NEW.target_id
               AND revision.stage = NEW.target_stage
               AND revision.revision_number = NEW.revision_number
               AND target.project_id = NEW.project_id;
    END CASE;

    IF revision_matches IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'review round revision does not match target/project/stage'
            USING ERRCODE = '23503';
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER review_rounds_validate_revision ON review_rounds;
CREATE TRIGGER review_rounds_validate_revision
    BEFORE INSERT OR UPDATE OF project_id, target_type, target_id, target_stage, revision_id, revision_number
    ON review_rounds
    FOR EACH ROW EXECUTE FUNCTION validate_review_round_revision();

ALTER TABLE reviews ADD COLUMN target_stage TEXT;
ALTER TABLE reviews
    ADD CONSTRAINT reviews_target_stage_check CHECK (
        (target_type = 'feature' AND target_stage IN (
            'feature', 'design', 'development', 'verification', 'acceptance'
        ))
        OR (target_type <> 'feature' AND target_stage IS NULL)
    );

CREATE FUNCTION validate_review_round_binding()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.review_round_id IS NULL THEN
        RETURN NEW;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM review_rounds round
         WHERE round.id = NEW.review_round_id
           AND round.project_id = NEW.project_id
           AND round.target_type = NEW.target_type
           AND round.target_id = NEW.target_id
           AND round.target_stage IS NOT DISTINCT FROM NEW.target_stage
           AND round.revision_number IS NOT DISTINCT FROM NEW.target_version
    ) THEN
        RAISE EXCEPTION 'review does not match its review round target/revision/stage'
            USING ERRCODE = '23503';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER reviews_validate_round_binding
    BEFORE INSERT OR UPDATE OF project_id, review_round_id, target_type, target_id, target_stage, target_version
    ON reviews
    FOR EACH ROW EXECUTE FUNCTION validate_review_round_binding();
CREATE INDEX idx_reviews_feature_stage
    ON reviews(target_id, target_stage, created_at DESC)
    WHERE target_type = 'feature';

-- Existing materialized canvas views must pick up truthful stage summaries on their next read.
UPDATE project_graph_revisions
   SET revision = revision + 1,
       updated_at = now();
