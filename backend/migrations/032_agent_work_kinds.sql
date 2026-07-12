-- Agent execution work is distinct from product Feature nodes on the workflow canvas.
-- Extend the derived work queue with requirement analysis, solution design and final acceptance.

ALTER TABLE project_work_prompts
  DROP CONSTRAINT project_work_prompts_work_type_check;
ALTER TABLE project_work_prompts
  ADD CONSTRAINT project_work_prompts_work_type_check
  CHECK (work_type IN ('analysis', 'design', 'dev', 'review', 'test', 'acceptance', 'split', 'triage'));

ALTER TABLE work_assignments
  DROP CONSTRAINT work_assignments_work_type_check;
ALTER TABLE work_assignments
  ADD CONSTRAINT work_assignments_work_type_check
  CHECK (work_type IN ('analysis', 'design', 'review', 'test', 'acceptance', 'split', 'triage'));

ALTER TABLE agent_identities
  ADD CONSTRAINT agent_identities_role_check
  CHECK (role IN ('analyst', 'developer', 'reviewer', 'tester', 'acceptor', 'architect', 'coordinator'));

ALTER TABLE project_agent_roles
  DROP CONSTRAINT project_agent_roles_role_check;
ALTER TABLE project_agent_roles
  ADD CONSTRAINT project_agent_roles_role_check
  CHECK (role IN ('analyst', 'developer', 'reviewer', 'tester', 'acceptor', 'architect', 'coordinator'));
