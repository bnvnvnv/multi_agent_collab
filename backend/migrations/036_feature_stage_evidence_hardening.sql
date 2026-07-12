-- Feature-stage evidence gates, contributor isolation, and cross-project test integrity.

ALTER TABLE feature_stage_revisions
    ADD COLUMN contributor_principals_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    ADD CONSTRAINT feature_stage_revision_contributors_array_check CHECK (
        jsonb_typeof(contributor_principals_json) = 'array'
    );

-- Fail closed on historical contamination. Operators must repair the source rows explicitly; the
-- migration must never guess which project/feature/task a test fact belonged to.
DO $$
DECLARE
    invalid_cases BIGINT;
    invalid_runs BIGINT;
BEGIN
    SELECT count(*) INTO invalid_cases
      FROM test_cases test_case
      LEFT JOIN tasks task ON task.id = test_case.task_id
      LEFT JOIN features feature ON feature.id = test_case.feature_id
      LEFT JOIN requirements requirement ON requirement.id = test_case.requirement_id
     WHERE (test_case.task_id IS NOT NULL AND (task.id IS NULL OR task.project_id <> test_case.project_id))
        OR (test_case.feature_id IS NOT NULL AND (feature.id IS NULL OR feature.project_id <> test_case.project_id))
        OR (test_case.requirement_id IS NOT NULL AND (requirement.id IS NULL OR requirement.project_id <> test_case.project_id))
        OR (test_case.task_id IS NOT NULL AND test_case.feature_id IS NOT NULL AND NOT EXISTS (
             SELECT 1 FROM feature_tasks link
              WHERE link.task_id = test_case.task_id AND link.feature_id = test_case.feature_id
                AND link.deleted_at IS NULL
           ))
        OR (test_case.task_id IS NOT NULL AND test_case.requirement_id IS NOT NULL AND NOT EXISTS (
             SELECT 1 FROM task_requirements direct_link
              WHERE direct_link.task_id = test_case.task_id
                AND direct_link.requirement_id = test_case.requirement_id
                AND direct_link.deleted_at IS NULL
             UNION ALL
             SELECT 1 FROM feature_tasks feature_task
             JOIN requirement_features requirement_feature
               ON requirement_feature.feature_id = feature_task.feature_id
              AND requirement_feature.requirement_id = test_case.requirement_id
              AND requirement_feature.deleted_at IS NULL
              WHERE feature_task.task_id = test_case.task_id AND feature_task.deleted_at IS NULL
           ));
    IF invalid_cases > 0 THEN
        RAISE EXCEPTION 'cannot install test integrity constraints: % historical test_cases are cross-project or mislinked', invalid_cases;
    END IF;

    SELECT count(*) INTO invalid_runs
      FROM test_runs run
      LEFT JOIN test_cases test_case ON test_case.id = run.test_case_id
      LEFT JOIN tasks task ON task.id = run.task_id
      LEFT JOIN changesets changeset ON changeset.id = run.changeset_id
     WHERE test_case.id IS NULL
        OR test_case.project_id <> run.project_id
        OR run.task_id IS DISTINCT FROM test_case.task_id
        OR (run.task_id IS NOT NULL AND (task.id IS NULL OR task.project_id <> run.project_id))
        OR (run.changeset_id IS NOT NULL AND (
             changeset.id IS NULL OR changeset.project_id <> run.project_id
             OR changeset.task_id IS DISTINCT FROM run.task_id
           ));
    IF invalid_runs > 0 THEN
        RAISE EXCEPTION 'cannot install test integrity constraints: % historical test_runs are cross-project or mislinked', invalid_runs;
    END IF;
END;
$$;

CREATE FUNCTION validate_test_case_scope()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.task_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM tasks task
         WHERE task.id = NEW.task_id AND task.project_id = NEW.project_id AND task.deleted_at IS NULL
    ) THEN
        RAISE EXCEPTION 'test case task does not belong to project' USING ERRCODE = '23503';
    END IF;
    IF NEW.feature_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM features feature
         WHERE feature.id = NEW.feature_id AND feature.project_id = NEW.project_id AND feature.deleted_at IS NULL
    ) THEN
        RAISE EXCEPTION 'test case feature does not belong to project' USING ERRCODE = '23503';
    END IF;
    IF NEW.requirement_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM requirements requirement
         WHERE requirement.id = NEW.requirement_id AND requirement.project_id = NEW.project_id
           AND requirement.deleted_at IS NULL
    ) THEN
        RAISE EXCEPTION 'test case requirement does not belong to project' USING ERRCODE = '23503';
    END IF;
    IF NEW.task_id IS NOT NULL AND NEW.feature_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM feature_tasks link
         WHERE link.task_id = NEW.task_id AND link.feature_id = NEW.feature_id AND link.deleted_at IS NULL
    ) THEN
        RAISE EXCEPTION 'test case feature is not linked to task' USING ERRCODE = '23514';
    END IF;
    IF NEW.task_id IS NOT NULL AND NEW.requirement_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM task_requirements direct_link
         WHERE direct_link.task_id = NEW.task_id AND direct_link.requirement_id = NEW.requirement_id
           AND direct_link.deleted_at IS NULL
        UNION ALL
        SELECT 1 FROM feature_tasks feature_task
        JOIN requirement_features requirement_feature
          ON requirement_feature.feature_id = feature_task.feature_id
         AND requirement_feature.requirement_id = NEW.requirement_id
         AND requirement_feature.deleted_at IS NULL
         WHERE feature_task.task_id = NEW.task_id AND feature_task.deleted_at IS NULL
    ) THEN
        RAISE EXCEPTION 'test case requirement is not linked to task' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER test_cases_validate_scope
    BEFORE INSERT OR UPDATE OF project_id, task_id, requirement_id, feature_id ON test_cases
    FOR EACH ROW EXECUTE FUNCTION validate_test_case_scope();

CREATE FUNCTION validate_test_run_scope()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    bound_task_id UUID;
    bound_project_id UUID;
BEGIN
    SELECT test_case.task_id, test_case.project_id INTO bound_task_id, bound_project_id
      FROM test_cases test_case WHERE test_case.id = NEW.test_case_id;
    IF bound_project_id IS NULL OR bound_project_id <> NEW.project_id THEN
        RAISE EXCEPTION 'test run test case does not belong to project' USING ERRCODE = '23503';
    END IF;
    IF NEW.task_id IS DISTINCT FROM bound_task_id THEN
        RAISE EXCEPTION 'test run task does not match test case task' USING ERRCODE = '23514';
    END IF;
    IF NEW.task_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM tasks task
         WHERE task.id = NEW.task_id AND task.project_id = NEW.project_id AND task.deleted_at IS NULL
    ) THEN
        RAISE EXCEPTION 'test run task does not belong to project' USING ERRCODE = '23503';
    END IF;
    IF NEW.changeset_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM changesets changeset
         WHERE changeset.id = NEW.changeset_id AND changeset.project_id = NEW.project_id
           AND changeset.task_id IS NOT DISTINCT FROM NEW.task_id
    ) THEN
        RAISE EXCEPTION 'test run changeset does not match project/task' USING ERRCODE = '23503';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER test_runs_validate_scope
    BEFORE INSERT OR UPDATE OF project_id, test_case_id, task_id, changeset_id ON test_runs
    FOR EACH ROW EXECUTE FUNCTION validate_test_run_scope();

-- Feature-stage review issues can predate any ChangeSet. These append-only facts provide an
-- explicit remediation and independent verification path without fabricating Git evidence.
CREATE TABLE feature_stage_issue_remediations (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    issue_id UUID NOT NULL REFERENCES issues(id),
    project_id UUID NOT NULL REFERENCES projects(id),
    feature_id UUID NOT NULL REFERENCES features(id),
    stage TEXT NOT NULL CHECK (stage IN ('feature','design','development','verification','acceptance')),
    remediation_number INT NOT NULL CHECK (remediation_number > 0),
    feature_revision_id UUID NOT NULL REFERENCES feature_versions(id),
    evidence_hash TEXT NOT NULL CHECK (evidence_hash ~ '^sha256:[0-9a-f]{64}$'),
    note TEXT NOT NULL,
    declared_by_account_id UUID NOT NULL REFERENCES accounts(id),
    declared_by_api_key_id UUID NOT NULL REFERENCES api_keys(id),
    declared_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(issue_id, remediation_number)
);

CREATE TABLE feature_stage_issue_verifications (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    remediation_id UUID NOT NULL UNIQUE REFERENCES feature_stage_issue_remediations(id),
    verdict TEXT NOT NULL CHECK (verdict IN ('passed','failed')),
    note TEXT,
    evidence_hash TEXT NOT NULL CHECK (evidence_hash ~ '^sha256:[0-9a-f]{64}$'),
    verified_by_account_id UUID NOT NULL REFERENCES accounts(id),
    verified_by_api_key_id UUID NOT NULL REFERENCES api_keys(id),
    verified_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_feature_stage_issue_remediations_issue
    ON feature_stage_issue_remediations(issue_id, remediation_number DESC);

CREATE TRIGGER feature_stage_issue_remediations_reject_update_delete
    BEFORE UPDATE OR DELETE ON feature_stage_issue_remediations
    FOR EACH ROW EXECUTE FUNCTION reject_issue_evidence_mutation();
CREATE TRIGGER feature_stage_issue_remediations_reject_truncate
    BEFORE TRUNCATE ON feature_stage_issue_remediations
    FOR EACH STATEMENT EXECUTE FUNCTION reject_issue_evidence_mutation();
CREATE TRIGGER feature_stage_issue_verifications_reject_update_delete
    BEFORE UPDATE OR DELETE ON feature_stage_issue_verifications
    FOR EACH ROW EXECUTE FUNCTION reject_issue_evidence_mutation();
CREATE TRIGGER feature_stage_issue_verifications_reject_truncate
    BEFORE TRUNCATE ON feature_stage_issue_verifications
    FOR EACH STATEMENT EXECUTE FUNCTION reject_issue_evidence_mutation();

UPDATE project_graph_revisions SET revision = revision + 1, updated_at = now();
