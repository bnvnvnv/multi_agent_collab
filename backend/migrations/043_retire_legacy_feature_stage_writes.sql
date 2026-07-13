-- Feature is a versioned Requirement-design artifact, not an executable workflow stage.
-- The migration runner wraps this file in one transaction, so stale rounds and claims
-- cannot remain half-retired if any statement fails.
-- Run this migration in the documented write-drained deployment window. The table locks
-- are a final barrier against an old application instance committing a legacy write between
-- the cleanup statements and the NOT VALID compatibility constraint.

LOCK TABLE review_rounds, work_assignments IN SHARE ROW EXCLUSIVE MODE;

UPDATE review_rounds
   SET status = 'superseded', closed_at = now()
 WHERE target_type = 'feature' AND status = 'open';

UPDATE work_assignments
   SET status = 'released', updated_at = now()
 WHERE target_type = 'feature' AND status = 'active';

-- Historical closed rounds remain queryable. NOT VALID preserves those rows while PostgreSQL still
-- rejects every new or updated Feature ReviewRound.
ALTER TABLE review_rounds
  ADD CONSTRAINT review_rounds_no_feature_stage_review_check
  CHECK (target_type <> 'feature') NOT VALID;

ALTER TABLE work_assignments
  ADD CONSTRAINT work_assignments_no_active_feature_check
  CHECK (target_type <> 'feature' OR status <> 'active');
