-- Keep the collaboration graph project-scoped even when an internal worker or operator writes
-- directly to PostgreSQL. API checks remain the friendly error boundary; these triggers are the
-- final integrity boundary.

DO $$
DECLARE
    invalid RECORD;
BEGIN
    FOR invalid IN
        SELECT relation, invalid_count FROM (
            SELECT 'requirement_features' AS relation, count(*)::bigint AS invalid_count
              FROM requirement_features link
              JOIN requirements requirement ON requirement.id = link.requirement_id
              JOIN features feature ON feature.id = link.feature_id
             WHERE requirement.project_id <> feature.project_id
            UNION ALL
            SELECT 'feature_design_docs', count(*)::bigint
              FROM feature_design_docs link
              JOIN features feature ON feature.id = link.feature_id
              JOIN design_docs design ON design.id = link.design_doc_id
             WHERE feature.project_id <> design.project_id
            UNION ALL
            SELECT 'feature_tasks', count(*)::bigint
              FROM feature_tasks link
              JOIN features feature ON feature.id = link.feature_id
              JOIN tasks task ON task.id = link.task_id
             WHERE feature.project_id <> task.project_id
            UNION ALL
            SELECT 'task_requirements', count(*)::bigint
              FROM task_requirements link
              JOIN tasks task ON task.id = link.task_id
              JOIN requirements requirement ON requirement.id = link.requirement_id
             WHERE task.project_id <> requirement.project_id
            UNION ALL
            SELECT 'task_design_docs', count(*)::bigint
              FROM task_design_docs link
              JOIN tasks task ON task.id = link.task_id
              JOIN design_docs design ON design.id = link.design_doc_id
             WHERE task.project_id <> design.project_id
            UNION ALL
            SELECT 'task_contract_links', count(*)::bigint
              FROM task_contract_links link
              JOIN tasks task ON task.id = link.task_id
              JOIN contracts contract ON contract.id = link.contract_id
             WHERE task.project_id <> contract.project_id
            UNION ALL
            SELECT 'contracts.design_doc_id', count(*)::bigint
              FROM contracts contract
              JOIN design_docs design ON design.id = contract.design_doc_id
             WHERE contract.project_id <> design.project_id
            UNION ALL
            SELECT 'impact_areas', count(*)::bigint
              FROM impact_areas area
              JOIN tasks task ON task.id = area.task_id
             WHERE area.project_id <> task.project_id
            UNION ALL
            SELECT 'task_dependencies', count(*)::bigint
              FROM task_dependencies dependency
              JOIN tasks source ON source.id = dependency.source_task_id
              JOIN tasks target ON target.id = dependency.target_task_id
             WHERE dependency.project_id <> source.project_id
                OR dependency.project_id <> target.project_id
            UNION ALL
            SELECT 'context_snapshots', count(*)::bigint
              FROM context_snapshots snapshot
              JOIN tasks task ON task.id = snapshot.task_id
             WHERE snapshot.project_id <> task.project_id
            UNION ALL
            SELECT 'changesets', count(*)::bigint
              FROM changesets changeset
              JOIN tasks task ON task.id = changeset.task_id
              JOIN repositories repository ON repository.id = changeset.repository_id
              LEFT JOIN context_snapshots snapshot ON snapshot.id = changeset.context_snapshot_id
             WHERE changeset.project_id <> task.project_id
                OR changeset.project_id <> repository.project_id
                OR (changeset.context_snapshot_id IS NOT NULL AND (
                    snapshot.id IS NULL OR snapshot.project_id <> changeset.project_id
                    OR snapshot.task_id <> changeset.task_id
                ))
            UNION ALL
            SELECT 'commit_records', count(*)::bigint
              FROM commit_records commit_record
              JOIN changesets changeset ON changeset.id = commit_record.changeset_id
             WHERE commit_record.repository_id <> changeset.repository_id
            UNION ALL
            SELECT 'test_data_snapshots', count(*)::bigint
              FROM test_data_snapshots snapshot
              LEFT JOIN tasks task ON task.id = snapshot.task_id
              LEFT JOIN test_cases test_case ON test_case.id = snapshot.test_case_id
             WHERE (snapshot.task_id IS NOT NULL AND (
                    task.id IS NULL OR task.project_id <> snapshot.project_id
                )) OR (snapshot.test_case_id IS NOT NULL AND (
                    test_case.id IS NULL OR test_case.project_id <> snapshot.project_id
                    OR (snapshot.task_id IS NOT NULL AND test_case.task_id IS DISTINCT FROM snapshot.task_id)
                ))
            UNION ALL
            SELECT 'test_environments', count(*)::bigint
              FROM test_environments environment
              LEFT JOIN test_environment_pools pool ON pool.id = environment.pool_id
              LEFT JOIN test_data_snapshots snapshot ON snapshot.id = environment.current_snapshot_id
              LEFT JOIN tasks task ON task.id = environment.leased_for_task_id
              LEFT JOIN test_cases test_case ON test_case.id = environment.leased_for_test_case_id
             WHERE (environment.pool_id IS NOT NULL AND (
                    pool.id IS NULL OR pool.project_id <> environment.project_id
                )) OR (environment.current_snapshot_id IS NOT NULL AND (
                    snapshot.id IS NULL OR snapshot.project_id <> environment.project_id
                )) OR (environment.leased_for_task_id IS NOT NULL AND (
                    task.id IS NULL OR task.project_id <> environment.project_id
                )) OR (environment.leased_for_test_case_id IS NOT NULL AND (
                    test_case.id IS NULL OR test_case.project_id <> environment.project_id
                    OR test_case.task_id IS DISTINCT FROM environment.leased_for_task_id
                ))
            UNION ALL
            SELECT 'runner_jobs', count(*)::bigint
              FROM runner_jobs job
              JOIN tasks task ON task.id = job.task_id
              JOIN changesets changeset ON changeset.id = job.changeset_id
              LEFT JOIN test_cases test_case ON test_case.id = job.test_case_id
              LEFT JOIN test_environments environment ON environment.id = job.environment_id
              LEFT JOIN test_data_snapshots snapshot ON snapshot.id = job.expected_snapshot_id
             WHERE job.project_id <> task.project_id
                OR job.project_id <> changeset.project_id
                OR job.task_id <> changeset.task_id
                OR (job.test_case_id IS NOT NULL AND (
                    test_case.id IS NULL OR test_case.project_id <> job.project_id
                    OR test_case.task_id <> job.task_id
                )) OR (job.environment_id IS NOT NULL AND (
                    environment.id IS NULL OR environment.project_id <> job.project_id
                )) OR (job.expected_snapshot_id IS NOT NULL AND (
                    snapshot.id IS NULL OR snapshot.project_id <> job.project_id
                ))
        ) checks
        WHERE invalid_count > 0
    LOOP
        RAISE EXCEPTION 'cannot install workflow relation constraints: % has % invalid rows',
            invalid.relation, invalid.invalid_count;
    END LOOP;
END;
$$;

CREATE FUNCTION validate_workflow_relation_scope()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    target_project_id UUID;
BEGIN
    IF TG_TABLE_NAME = 'requirement_features' THEN
        IF NOT EXISTS (
            SELECT 1 FROM requirements requirement
            JOIN features feature ON feature.id = NEW.feature_id
             WHERE requirement.id = NEW.requirement_id
               AND requirement.project_id = feature.project_id
        ) THEN
            RAISE EXCEPTION 'requirement and feature belong to different projects' USING ERRCODE = '23514';
        END IF;
    ELSIF TG_TABLE_NAME = 'feature_design_docs' THEN
        IF NOT EXISTS (
            SELECT 1 FROM features feature
            JOIN design_docs design ON design.id = NEW.design_doc_id
             WHERE feature.id = NEW.feature_id AND feature.project_id = design.project_id
        ) THEN
            RAISE EXCEPTION 'feature and design document belong to different projects' USING ERRCODE = '23514';
        END IF;
    ELSIF TG_TABLE_NAME = 'feature_tasks' THEN
        IF NOT EXISTS (
            SELECT 1 FROM features feature
            JOIN tasks task ON task.id = NEW.task_id
             WHERE feature.id = NEW.feature_id AND feature.project_id = task.project_id
        ) THEN
            RAISE EXCEPTION 'feature and task belong to different projects' USING ERRCODE = '23514';
        END IF;
    ELSIF TG_TABLE_NAME = 'task_requirements' THEN
        IF NOT EXISTS (
            SELECT 1 FROM tasks task
            JOIN requirements requirement ON requirement.id = NEW.requirement_id
             WHERE task.id = NEW.task_id AND task.project_id = requirement.project_id
        ) THEN
            RAISE EXCEPTION 'task and requirement belong to different projects' USING ERRCODE = '23514';
        END IF;
    ELSIF TG_TABLE_NAME = 'task_design_docs' THEN
        IF NOT EXISTS (
            SELECT 1 FROM tasks task
            JOIN design_docs design ON design.id = NEW.design_doc_id
             WHERE task.id = NEW.task_id AND task.project_id = design.project_id
        ) THEN
            RAISE EXCEPTION 'task and design document belong to different projects' USING ERRCODE = '23514';
        END IF;
    ELSIF TG_TABLE_NAME = 'task_contract_links' THEN
        IF NOT EXISTS (
            SELECT 1 FROM tasks task
            JOIN contracts contract ON contract.id = NEW.contract_id
             WHERE task.id = NEW.task_id AND task.project_id = contract.project_id
        ) THEN
            RAISE EXCEPTION 'task and contract belong to different projects' USING ERRCODE = '23514';
        END IF;
    ELSIF TG_TABLE_NAME = 'contracts' THEN
        IF NEW.design_doc_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM design_docs design
             WHERE design.id = NEW.design_doc_id AND design.project_id = NEW.project_id
        ) THEN
            RAISE EXCEPTION 'contract design document does not belong to project' USING ERRCODE = '23503';
        END IF;
    ELSIF TG_TABLE_NAME = 'impact_areas' THEN
        IF NOT EXISTS (
            SELECT 1 FROM tasks task WHERE task.id = NEW.task_id AND task.project_id = NEW.project_id
        ) THEN
            RAISE EXCEPTION 'impact area task does not belong to project' USING ERRCODE = '23503';
        END IF;
    ELSIF TG_TABLE_NAME = 'task_dependencies' THEN
        IF NEW.source_task_id = NEW.target_task_id OR NOT EXISTS (
            SELECT 1 FROM tasks source
            JOIN tasks target ON target.id = NEW.target_task_id
             WHERE source.id = NEW.source_task_id
               AND source.project_id = NEW.project_id AND target.project_id = NEW.project_id
        ) THEN
            RAISE EXCEPTION 'task dependency endpoints do not belong to project or are identical' USING ERRCODE = '23514';
        END IF;
    ELSIF TG_TABLE_NAME = 'context_snapshots' THEN
        IF NOT EXISTS (
            SELECT 1 FROM tasks task WHERE task.id = NEW.task_id AND task.project_id = NEW.project_id
        ) THEN
            RAISE EXCEPTION 'context snapshot task does not belong to project' USING ERRCODE = '23503';
        END IF;
    ELSIF TG_TABLE_NAME = 'changesets' THEN
        IF NOT EXISTS (
            SELECT 1 FROM tasks task
            JOIN repositories repository ON repository.id = NEW.repository_id
             WHERE task.id = NEW.task_id
               AND task.project_id = NEW.project_id AND repository.project_id = NEW.project_id
        ) THEN
            RAISE EXCEPTION 'changeset task/repository does not belong to project' USING ERRCODE = '23503';
        END IF;
        IF NEW.context_snapshot_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM context_snapshots snapshot
             WHERE snapshot.id = NEW.context_snapshot_id
               AND snapshot.project_id = NEW.project_id AND snapshot.task_id = NEW.task_id
        ) THEN
            RAISE EXCEPTION 'changeset context snapshot does not match project/task' USING ERRCODE = '23503';
        END IF;
    ELSIF TG_TABLE_NAME = 'commit_records' THEN
        IF NOT EXISTS (
            SELECT 1 FROM changesets changeset
             WHERE changeset.id = NEW.changeset_id AND changeset.repository_id = NEW.repository_id
        ) THEN
            RAISE EXCEPTION 'commit repository does not match changeset' USING ERRCODE = '23514';
        END IF;
    ELSIF TG_TABLE_NAME = 'test_data_snapshots' THEN
        IF NEW.task_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM tasks task WHERE task.id = NEW.task_id AND task.project_id = NEW.project_id
        ) THEN
            RAISE EXCEPTION 'test data snapshot task does not belong to project' USING ERRCODE = '23503';
        END IF;
        IF NEW.test_case_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM test_cases test_case
             WHERE test_case.id = NEW.test_case_id AND test_case.project_id = NEW.project_id
               AND (NEW.task_id IS NULL OR test_case.task_id IS NOT DISTINCT FROM NEW.task_id)
        ) THEN
            RAISE EXCEPTION 'test data snapshot test case does not match project/task' USING ERRCODE = '23503';
        END IF;
    ELSIF TG_TABLE_NAME = 'test_environments' THEN
        IF NEW.pool_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM test_environment_pools pool
             WHERE pool.id = NEW.pool_id AND pool.project_id = NEW.project_id
        ) THEN
            RAISE EXCEPTION 'test environment pool does not belong to project' USING ERRCODE = '23503';
        END IF;
        IF NEW.current_snapshot_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM test_data_snapshots snapshot
             WHERE snapshot.id = NEW.current_snapshot_id AND snapshot.project_id = NEW.project_id
        ) THEN
            RAISE EXCEPTION 'test environment snapshot does not belong to project' USING ERRCODE = '23503';
        END IF;
        IF NEW.leased_for_task_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM tasks task
             WHERE task.id = NEW.leased_for_task_id AND task.project_id = NEW.project_id
        ) THEN
            RAISE EXCEPTION 'test environment task does not belong to project' USING ERRCODE = '23503';
        END IF;
        IF NEW.leased_for_test_case_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM test_cases test_case
             WHERE test_case.id = NEW.leased_for_test_case_id AND test_case.project_id = NEW.project_id
               AND test_case.task_id IS NOT DISTINCT FROM NEW.leased_for_task_id
        ) THEN
            RAISE EXCEPTION 'test environment test case does not match project/task' USING ERRCODE = '23503';
        END IF;
    ELSIF TG_TABLE_NAME = 'runner_jobs' THEN
        IF NOT EXISTS (
            SELECT 1 FROM tasks task
            JOIN changesets changeset ON changeset.id = NEW.changeset_id
             WHERE task.id = NEW.task_id AND task.project_id = NEW.project_id
               AND changeset.project_id = NEW.project_id AND changeset.task_id = NEW.task_id
        ) THEN
            RAISE EXCEPTION 'runner job changeset/task does not belong to project' USING ERRCODE = '23503';
        END IF;
        IF NEW.test_case_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM test_cases test_case
             WHERE test_case.id = NEW.test_case_id
               AND test_case.project_id = NEW.project_id AND test_case.task_id = NEW.task_id
        ) THEN
            RAISE EXCEPTION 'runner job test case does not match project/task' USING ERRCODE = '23503';
        END IF;
        IF NEW.environment_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM test_environments environment
             WHERE environment.id = NEW.environment_id AND environment.project_id = NEW.project_id
        ) THEN
            RAISE EXCEPTION 'runner job environment does not belong to project' USING ERRCODE = '23503';
        END IF;
        IF NEW.expected_snapshot_id IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM test_data_snapshots snapshot
             WHERE snapshot.id = NEW.expected_snapshot_id AND snapshot.project_id = NEW.project_id
        ) THEN
            RAISE EXCEPTION 'runner job snapshot does not belong to project' USING ERRCODE = '23503';
        END IF;
    ELSIF TG_TABLE_NAME = 'work_assignments' THEN
        CASE NEW.target_type
            WHEN 'requirement' THEN SELECT project_id INTO target_project_id FROM requirements WHERE id = NEW.target_id;
            WHEN 'feature' THEN SELECT project_id INTO target_project_id FROM features WHERE id = NEW.target_id;
            WHEN 'design_doc' THEN SELECT project_id INTO target_project_id FROM design_docs WHERE id = NEW.target_id;
            WHEN 'contract' THEN SELECT project_id INTO target_project_id FROM contracts WHERE id = NEW.target_id;
            WHEN 'task' THEN SELECT project_id INTO target_project_id FROM tasks WHERE id = NEW.target_id;
            WHEN 'changeset' THEN SELECT project_id INTO target_project_id FROM changesets WHERE id = NEW.target_id;
            WHEN 'issue' THEN SELECT project_id INTO target_project_id FROM issues WHERE id = NEW.target_id;
            ELSE target_project_id := NULL;
        END CASE;
        IF target_project_id IS NULL OR target_project_id <> NEW.project_id THEN
            RAISE EXCEPTION 'work assignment target does not belong to project' USING ERRCODE = '23503';
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER requirement_features_validate_scope
    BEFORE INSERT OR UPDATE OF requirement_id, feature_id ON requirement_features
    FOR EACH ROW EXECUTE FUNCTION validate_workflow_relation_scope();
CREATE TRIGGER feature_design_docs_validate_scope
    BEFORE INSERT OR UPDATE OF feature_id, design_doc_id ON feature_design_docs
    FOR EACH ROW EXECUTE FUNCTION validate_workflow_relation_scope();
CREATE TRIGGER feature_tasks_validate_scope
    BEFORE INSERT OR UPDATE OF feature_id, task_id ON feature_tasks
    FOR EACH ROW EXECUTE FUNCTION validate_workflow_relation_scope();
CREATE TRIGGER task_requirements_validate_scope
    BEFORE INSERT OR UPDATE OF task_id, requirement_id ON task_requirements
    FOR EACH ROW EXECUTE FUNCTION validate_workflow_relation_scope();
CREATE TRIGGER task_design_docs_validate_scope
    BEFORE INSERT OR UPDATE OF task_id, design_doc_id ON task_design_docs
    FOR EACH ROW EXECUTE FUNCTION validate_workflow_relation_scope();
CREATE TRIGGER task_contract_links_validate_scope
    BEFORE INSERT OR UPDATE OF task_id, contract_id ON task_contract_links
    FOR EACH ROW EXECUTE FUNCTION validate_workflow_relation_scope();
CREATE TRIGGER contracts_validate_design_scope
    BEFORE INSERT OR UPDATE OF project_id, design_doc_id ON contracts
    FOR EACH ROW EXECUTE FUNCTION validate_workflow_relation_scope();
CREATE TRIGGER impact_areas_validate_scope
    BEFORE INSERT OR UPDATE OF project_id, task_id ON impact_areas
    FOR EACH ROW EXECUTE FUNCTION validate_workflow_relation_scope();
CREATE TRIGGER task_dependencies_validate_scope
    BEFORE INSERT OR UPDATE OF project_id, source_task_id, target_task_id ON task_dependencies
    FOR EACH ROW EXECUTE FUNCTION validate_workflow_relation_scope();
CREATE TRIGGER context_snapshots_validate_scope
    BEFORE INSERT OR UPDATE OF project_id, task_id ON context_snapshots
    FOR EACH ROW EXECUTE FUNCTION validate_workflow_relation_scope();
CREATE TRIGGER changesets_validate_scope
    BEFORE INSERT OR UPDATE OF project_id, task_id, repository_id, context_snapshot_id ON changesets
    FOR EACH ROW EXECUTE FUNCTION validate_workflow_relation_scope();
CREATE TRIGGER commit_records_validate_scope
    BEFORE INSERT OR UPDATE OF changeset_id, repository_id ON commit_records
    FOR EACH ROW EXECUTE FUNCTION validate_workflow_relation_scope();
CREATE TRIGGER test_data_snapshots_validate_scope
    BEFORE INSERT OR UPDATE OF project_id, task_id, test_case_id ON test_data_snapshots
    FOR EACH ROW EXECUTE FUNCTION validate_workflow_relation_scope();
CREATE TRIGGER test_environments_validate_scope
    BEFORE INSERT OR UPDATE OF project_id, pool_id, current_snapshot_id,
        leased_for_task_id, leased_for_test_case_id ON test_environments
    FOR EACH ROW EXECUTE FUNCTION validate_workflow_relation_scope();
CREATE TRIGGER runner_jobs_validate_scope
    BEFORE INSERT OR UPDATE OF project_id, task_id, changeset_id, test_case_id,
        environment_id, expected_snapshot_id ON runner_jobs
    FOR EACH ROW EXECUTE FUNCTION validate_workflow_relation_scope();
CREATE TRIGGER work_assignments_validate_scope
    BEFORE INSERT OR UPDATE OF project_id, target_type, target_id ON work_assignments
    FOR EACH ROW EXECUTE FUNCTION validate_workflow_relation_scope();
