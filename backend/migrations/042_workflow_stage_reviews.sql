-- Append-only adversarial review facts for Requirement planning and Task delivery stages.
-- Legacy Feature stage facts remain readable; migration 043 closes open rounds and forbids new writes.
-- target_stage=NULL Requirement/Task reviews remain valid compatibility facts.

CREATE TABLE workflow_stage_revisions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    scope_type TEXT NOT NULL CHECK (scope_type IN ('requirement', 'task')),
    scope_id UUID NOT NULL,
    stage TEXT NOT NULL,
    revision_number INT NOT NULL CHECK (revision_number > 0),
    snapshot_json JSONB NOT NULL,
    evidence_hash TEXT NOT NULL CHECK (evidence_hash ~ '^sha256:[0-9a-f]{64}$'),
    content_hash TEXT NOT NULL CHECK (content_hash ~ '^sha256:[0-9a-f]{64}$'),
    contributor_principals_json JSONB NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(contributor_principals_json) = 'array'),
    created_by_account_id UUID NOT NULL REFERENCES accounts(id),
    created_by_api_key_id UUID NOT NULL REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT workflow_stage_revisions_scope_stage_check CHECK (
        (scope_type = 'requirement' AND stage IN ('analysis', 'design', 'split'))
        OR (scope_type = 'task' AND stage IN ('development', 'verification', 'acceptance'))
    ),
    UNIQUE(scope_type, scope_id, stage, revision_number)
);

CREATE TABLE workflow_stage_revision_bases (
    revision_id UUID NOT NULL REFERENCES workflow_stage_revisions(id),
    basis_review_round_id UUID NOT NULL REFERENCES review_rounds(id),
    ordinal INT NOT NULL CHECK (ordinal > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY(revision_id, basis_review_round_id),
    UNIQUE(revision_id, ordinal)
);

CREATE FUNCTION validate_workflow_stage_revision_scope()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.scope_type = 'requirement' AND NOT EXISTS (
        SELECT 1 FROM requirements requirement
         WHERE requirement.id = NEW.scope_id AND requirement.project_id = NEW.project_id
           AND requirement.deleted_at IS NULL
    ) THEN
        RAISE EXCEPTION 'workflow stage Requirement does not belong to project' USING ERRCODE = '23503';
    END IF;
    IF NEW.scope_type = 'task' AND NOT EXISTS (
        SELECT 1 FROM tasks task
         WHERE task.id = NEW.scope_id AND task.project_id = NEW.project_id AND task.deleted_at IS NULL
    ) THEN
        RAISE EXCEPTION 'workflow stage Task does not belong to project' USING ERRCODE = '23503';
    END IF;
    RETURN NEW;
END;
$$;

CREATE FUNCTION validate_workflow_stage_revision_basis()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    revision workflow_stage_revisions%ROWTYPE;
BEGIN
    SELECT * INTO revision FROM workflow_stage_revisions WHERE id = NEW.revision_id;
    IF NOT EXISTS (
        SELECT 1 FROM review_rounds basis
         WHERE basis.id = NEW.basis_review_round_id
           AND basis.project_id = revision.project_id
           AND basis.status = 'approved'
           AND (
             (revision.scope_type = 'requirement' AND revision.stage = 'design'
               AND basis.target_type = 'requirement' AND basis.target_id = revision.scope_id
               AND basis.target_stage IS NULL)
             OR
             (revision.scope_type = 'requirement' AND revision.stage = 'split'
               AND basis.target_type = 'requirement' AND basis.target_id = revision.scope_id
               AND basis.target_stage = 'design')
             OR
             (revision.scope_type = 'task' AND revision.stage = 'development'
               AND basis.target_type = 'requirement' AND basis.target_stage = 'split'
               AND EXISTS (
                 SELECT 1 FROM task_requirements direct_link
                  WHERE direct_link.task_id = revision.scope_id
                    AND direct_link.requirement_id = basis.target_id AND direct_link.deleted_at IS NULL
                 UNION ALL
                 SELECT 1 FROM feature_tasks feature_task
                 JOIN requirement_features requirement_feature
                   ON requirement_feature.feature_id = feature_task.feature_id
                  AND requirement_feature.requirement_id = basis.target_id
                  AND requirement_feature.deleted_at IS NULL
                  WHERE feature_task.task_id = revision.scope_id AND feature_task.deleted_at IS NULL
               ))
             OR
             (revision.scope_type = 'task' AND revision.stage = 'verification'
               AND basis.target_type = 'task' AND basis.target_id = revision.scope_id
               AND basis.target_stage = 'development')
             OR
             (revision.scope_type = 'task' AND revision.stage = 'acceptance'
               AND basis.target_type = 'task' AND basis.target_id = revision.scope_id
               AND basis.target_stage = 'verification')
           )
    ) THEN
        RAISE EXCEPTION 'workflow stage basis is not a current-scope predecessor approval'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER workflow_stage_revisions_validate_scope
    BEFORE INSERT ON workflow_stage_revisions
    FOR EACH ROW EXECUTE FUNCTION validate_workflow_stage_revision_scope();
CREATE TRIGGER workflow_stage_revisions_set_content_hash
    BEFORE INSERT ON workflow_stage_revisions
    FOR EACH ROW EXECUTE FUNCTION set_workflow_revision_content_hash();
CREATE TRIGGER workflow_stage_revisions_reject_mutation
    BEFORE UPDATE OR DELETE OR TRUNCATE ON workflow_stage_revisions
    FOR EACH STATEMENT EXECUTE FUNCTION reject_workflow_revision_mutation();
CREATE TRIGGER workflow_stage_revision_bases_validate
    BEFORE INSERT ON workflow_stage_revision_bases
    FOR EACH ROW EXECUTE FUNCTION validate_workflow_stage_revision_basis();
CREATE TRIGGER workflow_stage_revision_bases_reject_mutation
    BEFORE UPDATE OR DELETE OR TRUNCATE ON workflow_stage_revision_bases
    FOR EACH STATEMENT EXECUTE FUNCTION reject_workflow_revision_mutation();

CREATE INDEX idx_workflow_stage_revisions_scope_stage
    ON workflow_stage_revisions(scope_type, scope_id, stage, revision_number DESC);
CREATE INDEX idx_workflow_stage_revisions_project_created
    ON workflow_stage_revisions(project_id, created_at DESC);
CREATE INDEX idx_workflow_stage_revision_bases_round
    ON workflow_stage_revision_bases(basis_review_round_id);

ALTER TABLE review_rounds DROP CONSTRAINT review_rounds_target_stage_check;
ALTER TABLE review_rounds ADD CONSTRAINT review_rounds_target_stage_check CHECK (
    (target_type = 'feature' AND target_stage IN ('feature','design','development','verification','acceptance'))
    OR (target_type = 'requirement' AND (target_stage IS NULL OR target_stage IN ('analysis','design','split')))
    OR (target_type = 'task' AND (target_stage IS NULL OR target_stage IN ('development','verification','acceptance')))
    OR (target_type NOT IN ('feature','requirement','task') AND target_stage IS NULL)
);

ALTER TABLE reviews DROP CONSTRAINT reviews_target_stage_check;
ALTER TABLE reviews ADD CONSTRAINT reviews_target_stage_check CHECK (
    (target_type = 'feature' AND target_stage IN ('feature','design','development','verification','acceptance'))
    OR (target_type = 'requirement' AND (target_stage IS NULL OR target_stage IN ('analysis','design','split')))
    OR (target_type = 'task' AND (target_stage IS NULL OR target_stage IN ('development','verification','acceptance')))
    OR (target_type NOT IN ('feature','requirement','task') AND target_stage IS NULL)
);

CREATE OR REPLACE FUNCTION validate_review_round_revision()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    revision_matches BOOLEAN := false;
BEGIN
    CASE NEW.target_type
        WHEN 'requirement' THEN
            IF NEW.target_stage IS NULL THEN
                SELECT true INTO revision_matches
                  FROM requirement_versions revision
                  JOIN requirements target ON target.id = revision.requirement_id
                 WHERE revision.id = NEW.revision_id AND revision.requirement_id = NEW.target_id
                   AND revision.version = NEW.revision_number AND target.project_id = NEW.project_id;
            ELSE
                SELECT true INTO revision_matches
                  FROM workflow_stage_revisions revision
                 WHERE revision.id = NEW.revision_id AND revision.project_id = NEW.project_id
                   AND revision.scope_type = 'requirement' AND revision.scope_id = NEW.target_id
                   AND revision.stage = NEW.target_stage AND revision.revision_number = NEW.revision_number;
            END IF;
        WHEN 'design_doc' THEN
            SELECT true INTO revision_matches FROM design_versions revision
            JOIN design_docs target ON target.id = revision.design_doc_id
             WHERE revision.id = NEW.revision_id AND revision.design_doc_id = NEW.target_id
               AND revision.version = NEW.revision_number AND target.project_id = NEW.project_id;
        WHEN 'contract' THEN
            SELECT true INTO revision_matches FROM contract_versions revision
            JOIN contracts target ON target.id = revision.contract_id
             WHERE revision.id = NEW.revision_id AND revision.contract_id = NEW.target_id
               AND revision.version = NEW.revision_number AND target.project_id = NEW.project_id;
        WHEN 'task' THEN
            IF NEW.target_stage IS NULL THEN
                SELECT true INTO revision_matches FROM task_versions revision
                JOIN tasks target ON target.id = revision.task_id
                 WHERE revision.id = NEW.revision_id AND revision.task_id = NEW.target_id
                   AND revision.version = NEW.revision_number AND target.project_id = NEW.project_id;
            ELSE
                SELECT true INTO revision_matches FROM workflow_stage_revisions revision
                 WHERE revision.id = NEW.revision_id AND revision.project_id = NEW.project_id
                   AND revision.scope_type = 'task' AND revision.scope_id = NEW.target_id
                   AND revision.stage = NEW.target_stage AND revision.revision_number = NEW.revision_number;
            END IF;
        WHEN 'changeset' THEN
            SELECT true INTO revision_matches FROM changesets target
             WHERE target.id = NEW.target_id AND NEW.revision_id = target.id
               AND NEW.revision_number = 1 AND target.project_id = NEW.project_id;
        WHEN 'feature' THEN
            SELECT true INTO revision_matches FROM feature_stage_revisions revision
            JOIN features target ON target.id = revision.feature_id
             WHERE revision.id = NEW.revision_id AND revision.feature_id = NEW.target_id
               AND revision.stage = NEW.target_stage AND revision.revision_number = NEW.revision_number
               AND target.project_id = NEW.project_id;
    END CASE;
    IF revision_matches IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'review round revision does not match target/project/stage' USING ERRCODE = '23503';
    END IF;
    RETURN NEW;
END;
$$;

UPDATE project_graph_revisions SET revision = revision + 1, updated_at = now();
