-- Active Agent claims are part of the compact canvas projection. Any lease/assignment mutation
-- must invalidate materialized views, including lazy expiration paths that do not write Timeline.

CREATE FUNCTION bump_worker_claim_graph_revision()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    affected_project_id UUID;
BEGIN
    IF TG_TABLE_NAME = 'task_leases' THEN
        SELECT task.project_id INTO affected_project_id
          FROM tasks task
         WHERE task.id = CASE WHEN TG_OP = 'DELETE' THEN OLD.task_id ELSE NEW.task_id END;
    ELSE
        affected_project_id := CASE WHEN TG_OP = 'DELETE' THEN OLD.project_id ELSE NEW.project_id END;
    END IF;

    IF affected_project_id IS NOT NULL THEN
        INSERT INTO project_graph_revisions (project_id, revision)
        VALUES (affected_project_id, 1)
        ON CONFLICT (project_id)
        DO UPDATE SET revision = project_graph_revisions.revision + 1, updated_at = now();
    END IF;

    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER work_assignments_bump_graph_revision
    AFTER INSERT OR UPDATE OR DELETE ON work_assignments
    FOR EACH ROW EXECUTE FUNCTION bump_worker_claim_graph_revision();

CREATE TRIGGER task_leases_bump_graph_revision
    AFTER INSERT OR UPDATE OR DELETE ON task_leases
    FOR EACH ROW EXECUTE FUNCTION bump_worker_claim_graph_revision();

-- Existing views were materialized before worker claims were part of their projection data.
UPDATE project_graph_revisions
   SET revision = revision + 1,
       updated_at = now();
