-- Phase 3 red-team hardening: immutable severity history and project-scoped Issue relations.

CREATE FUNCTION issue_severity_rank(value TEXT)
RETURNS INT
LANGUAGE sql
IMMUTABLE
STRICT
AS $$
    SELECT CASE value
        WHEN 'low' THEN 1
        WHEN 'medium' THEN 2
        WHEN 'high' THEN 3
        WHEN 'critical' THEN 4
        ELSE 0
    END
$$;

ALTER TABLE issues ADD COLUMN max_severity TEXT;
UPDATE issues SET max_severity = severity;
ALTER TABLE issues ALTER COLUMN max_severity SET NOT NULL;
ALTER TABLE issues ADD CONSTRAINT issues_max_severity_check
    CHECK (max_severity IN ('low', 'medium', 'high', 'critical'));

CREATE FUNCTION maintain_issue_max_severity()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        NEW.max_severity := NEW.severity;
    ELSE
        IF issue_severity_rank(NEW.severity) > issue_severity_rank(OLD.max_severity) THEN
            NEW.max_severity := NEW.severity;
        ELSE
            NEW.max_severity := OLD.max_severity;
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER issues_maintain_max_severity
    BEFORE INSERT OR UPDATE OF severity, max_severity ON issues
    FOR EACH ROW EXECUTE FUNCTION maintain_issue_max_severity();

CREATE TABLE issue_severity_history (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    issue_id UUID NOT NULL REFERENCES issues(id),
    from_severity TEXT CHECK (from_severity IS NULL OR from_severity IN ('low', 'medium', 'high', 'critical')),
    to_severity TEXT NOT NULL CHECK (to_severity IN ('low', 'medium', 'high', 'critical')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO issue_severity_history (issue_id, from_severity, to_severity, created_at)
SELECT id, NULL, severity, created_at FROM issues;

CREATE FUNCTION record_issue_severity_history()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        INSERT INTO issue_severity_history (issue_id, from_severity, to_severity)
        VALUES (NEW.id, NULL, NEW.severity);
    ELSIF NEW.severity IS DISTINCT FROM OLD.severity THEN
        INSERT INTO issue_severity_history (issue_id, from_severity, to_severity)
        VALUES (NEW.id, OLD.severity, NEW.severity);
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER issues_record_severity_history
    AFTER INSERT OR UPDATE OF severity ON issues
    FOR EACH ROW EXECUTE FUNCTION record_issue_severity_history();

CREATE INDEX idx_issue_severity_history_issue
    ON issue_severity_history(issue_id, created_at DESC, id DESC);
CREATE TRIGGER issue_severity_history_reject_update_delete
    BEFORE UPDATE OR DELETE ON issue_severity_history
    FOR EACH ROW EXECUTE FUNCTION reject_issue_evidence_mutation();
CREATE TRIGGER issue_severity_history_reject_truncate
    BEFORE TRUNCATE ON issue_severity_history
    FOR EACH STATEMENT EXECUTE FUNCTION reject_issue_evidence_mutation();

CREATE FUNCTION issue_target_project_id(_target_type TEXT, _target_id UUID)
RETURNS UUID
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
    target_project_id UUID;
BEGIN
    CASE _target_type
        WHEN 'requirement' THEN SELECT requirement.project_id INTO target_project_id FROM requirements requirement WHERE requirement.id = _target_id AND requirement.deleted_at IS NULL;
        WHEN 'feature' THEN SELECT feature.project_id INTO target_project_id FROM features feature WHERE feature.id = _target_id AND feature.deleted_at IS NULL;
        WHEN 'design_doc' THEN SELECT design_doc.project_id INTO target_project_id FROM design_docs design_doc WHERE design_doc.id = _target_id AND design_doc.deleted_at IS NULL;
        WHEN 'contract' THEN SELECT contract.project_id INTO target_project_id FROM contracts contract WHERE contract.id = _target_id AND contract.deleted_at IS NULL;
        WHEN 'task' THEN SELECT task.project_id INTO target_project_id FROM tasks task WHERE task.id = _target_id AND task.deleted_at IS NULL;
        WHEN 'changeset' THEN SELECT changeset.project_id INTO target_project_id FROM changesets changeset WHERE changeset.id = _target_id;
        WHEN 'test_case' THEN SELECT test_case.project_id INTO target_project_id FROM test_cases test_case WHERE test_case.id = _target_id;
        WHEN 'test_run' THEN SELECT test_run.project_id INTO target_project_id FROM test_runs test_run WHERE test_run.id = _target_id;
        WHEN 'review' THEN SELECT review.project_id INTO target_project_id FROM reviews review WHERE review.id = _target_id;
        WHEN 'conflict' THEN SELECT conflict.project_id INTO target_project_id FROM conflicts conflict WHERE conflict.id = _target_id;
        WHEN 'ci_run' THEN SELECT ci_run.project_id INTO target_project_id FROM ci_runs ci_run WHERE ci_run.id = _target_id;
        ELSE RETURN NULL;
    END CASE;
    RETURN target_project_id;
END;
$$;

DO $$
DECLARE
    invalid_links INT;
BEGIN
    SELECT count(*)::int INTO invalid_links
      FROM issue_links link
      JOIN issues issue ON issue.id = link.issue_id
     WHERE link.target_type NOT IN (
               'requirement', 'feature', 'design_doc', 'contract', 'task', 'changeset',
               'test_case', 'test_run', 'review', 'conflict', 'ci_run'
           )
        OR issue_target_project_id(link.target_type, link.target_id) IS DISTINCT FROM issue.project_id;
    IF invalid_links > 0 THEN
        RAISE EXCEPTION '020_issue_scope_hardening refused: % invalid or cross-project issue_links require explicit repair', invalid_links;
    END IF;
END;
$$;

ALTER TABLE issue_links ADD CONSTRAINT issue_links_target_type_check CHECK (target_type IN (
    'requirement', 'feature', 'design_doc', 'contract', 'task', 'changeset',
    'test_case', 'test_run', 'review', 'conflict', 'ci_run'
));

CREATE FUNCTION validate_issue_link_project()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    issue_project_id UUID;
    target_project_id UUID;
BEGIN
    SELECT project_id INTO issue_project_id FROM issues WHERE id = NEW.issue_id;
    target_project_id := issue_target_project_id(NEW.target_type, NEW.target_id);
    IF target_project_id IS NULL THEN
        RAISE EXCEPTION 'Issue link target does not exist or target type is not allowed'
            USING ERRCODE = '23503';
    END IF;
    IF target_project_id IS DISTINCT FROM issue_project_id THEN
        RAISE EXCEPTION 'Issue link target must belong to the same project as the Issue'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER issue_links_validate_project
    BEFORE INSERT OR UPDATE OF issue_id, target_type, target_id ON issue_links
    FOR EACH ROW EXECUTE FUNCTION validate_issue_link_project();

DO $$
DECLARE
    invalid_sources INT;
BEGIN
    SELECT count(*)::int INTO invalid_sources
      FROM issues issue
     WHERE (issue.source_type = 'manual' AND issue.source_id IS NOT NULL)
        OR (issue.source_type <> 'manual' AND issue.source_id IS NULL)
        OR (issue.source_type = 'test_run' AND issue_target_project_id('test_run', issue.source_id) IS DISTINCT FROM issue.project_id)
        OR (issue.source_type = 'review' AND issue_target_project_id('review', issue.source_id) IS DISTINCT FROM issue.project_id)
        OR (issue.source_type = 'conflict' AND issue_target_project_id('conflict', issue.source_id) IS DISTINCT FROM issue.project_id)
        OR (issue.source_type = 'escalation' AND issue_target_project_id('task', issue.source_id) IS DISTINCT FROM issue.project_id)
        OR (issue.source_type = 'ci_run' AND issue_target_project_id('ci_run', issue.source_id) IS DISTINCT FROM issue.project_id)
        OR issue.source_type NOT IN ('test_run', 'review', 'conflict', 'manual', 'escalation', 'ci_run');
    IF invalid_sources > 0 THEN
        RAISE EXCEPTION '020_issue_scope_hardening refused: % invalid or cross-project Issue sources require explicit repair', invalid_sources;
    END IF;
END;
$$;

ALTER TABLE issues ADD CONSTRAINT issues_source_type_check
    CHECK (source_type IN ('test_run', 'review', 'conflict', 'manual', 'escalation', 'ci_run'));
ALTER TABLE issues ADD CONSTRAINT issues_source_id_presence_check
    CHECK ((source_type = 'manual' AND source_id IS NULL) OR (source_type <> 'manual' AND source_id IS NOT NULL));

CREATE FUNCTION validate_issue_source_project()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    source_target_type TEXT;
    source_project_id UUID;
BEGIN
    IF NEW.source_type = 'manual' THEN
        IF NEW.source_id IS NOT NULL THEN
            RAISE EXCEPTION 'Manual Issue cannot declare source_id' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.source_id IS NULL THEN
        RAISE EXCEPTION 'Non-manual Issue must declare source_id' USING ERRCODE = '23514';
    END IF;
    source_target_type := CASE NEW.source_type WHEN 'escalation' THEN 'task' ELSE NEW.source_type END;
    source_project_id := issue_target_project_id(source_target_type, NEW.source_id);
    IF source_project_id IS NULL THEN
        RAISE EXCEPTION 'Issue source does not exist' USING ERRCODE = '23503';
    END IF;
    IF source_project_id IS DISTINCT FROM NEW.project_id THEN
        RAISE EXCEPTION 'Issue source must belong to the same project as the Issue' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER issues_validate_source_project
    BEFORE INSERT OR UPDATE OF project_id, source_type, source_id ON issues
    FOR EACH ROW EXECUTE FUNCTION validate_issue_source_project();
