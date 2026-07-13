-- ChangeSet is immutable code evidence for the Task development stage. The Task stage ReviewRound
-- is the only adversarial code review truth. Retire legacy duplicate ChangeSet review work atomically.
-- Run this migration in the documented write-drained deployment window. The table locks
-- prevent an old application instance from racing a legacy write into the retirement transaction.

LOCK TABLE review_rounds, work_assignments IN SHARE ROW EXCLUSIVE MODE;
LOCK TABLE tasks, changesets, task_leases IN SHARE ROW EXCLUSIVE MODE;

-- Preserve legacy delivery evidence without fabricating a Task-stage approval. In-flight Tasks
-- return to the original development node so a new Agent can claim them and submit the existing
-- ChangeSet through the canonical development ReviewRound.
CREATE TEMP TABLE phase17_legacy_delivery_requeue ON COMMIT DROP AS
SELECT DISTINCT ON (task.id)
       task.id AS task_id,
       task.project_id,
       task.title,
       task.status AS prior_status,
       changeset.id AS changeset_id
  FROM tasks task
  JOIN LATERAL (
    SELECT candidate.id
      FROM changesets candidate
     WHERE candidate.task_id = task.id AND candidate.status <> 'superseded'
     ORDER BY candidate.submitted_at DESC, candidate.id DESC
     LIMIT 1
  ) changeset ON true
 WHERE task.deleted_at IS NULL
   AND task.status IN ('changeset_submitted','ci_running','code_reviewing','testing','passed')
   AND NOT EXISTS (
     SELECT 1 FROM review_rounds canonical
      WHERE canonical.target_type = 'task' AND canonical.target_id = task.id
        AND canonical.target_stage = 'development'
   );

UPDATE task_leases lease
   SET status = 'released'
  FROM phase17_legacy_delivery_requeue legacy
 WHERE lease.task_id = legacy.task_id AND lease.status = 'active';

UPDATE changesets changeset
   SET status = 'submitted', review_status = NULL, updated_at = now()
  FROM phase17_legacy_delivery_requeue legacy
 WHERE changeset.id = legacy.changeset_id;

INSERT INTO timeline_events
  (project_id, event_type, target_type, target_id, actor_display_name, summary, payload)
SELECT legacy.project_id,
       'task.phase17_delivery_requeued',
       'task',
       legacy.task_id,
       'migration:044',
       format('任务「%s」迁移到六阶段代码编写节点重新评审', legacy.title),
       jsonb_build_object(
         'fromStatus', legacy.prior_status,
         'toStatus', 'ready',
         'changesetId', legacy.changeset_id,
         'reason', 'retire_legacy_changeset_review'
       )
  FROM phase17_legacy_delivery_requeue legacy;

UPDATE tasks task
   SET status = 'ready', previous_status = legacy.prior_status,
       assignee_account_id = NULL, assignee_api_key_id = NULL, assignee_agent_id = NULL,
       updated_at = now()
  FROM phase17_legacy_delivery_requeue legacy
 WHERE task.id = legacy.task_id;

UPDATE review_rounds
   SET status = 'superseded', closed_at = now()
 WHERE target_type = 'changeset' AND status = 'open';

UPDATE work_assignments
   SET status = 'released', updated_at = now()
 WHERE target_type = 'changeset' AND status = 'active';

-- Historical closed rounds remain queryable. NOT VALID preserves those rows while PostgreSQL still
-- rejects every new or updated ChangeSet ReviewRound.
ALTER TABLE review_rounds
  ADD CONSTRAINT review_rounds_no_changeset_review_check
  CHECK (target_type <> 'changeset') NOT VALID;

ALTER TABLE work_assignments
  ADD CONSTRAINT work_assignments_no_active_changeset_review_check
  CHECK (target_type <> 'changeset' OR status <> 'active');
