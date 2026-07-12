-- Requirement analysis is a first-class project Agent role.
ALTER TABLE project_agent_roles
  DROP CONSTRAINT project_agent_roles_role_check;

ALTER TABLE project_agent_roles
  ADD CONSTRAINT project_agent_roles_role_check
  CHECK (role IN ('analyst', 'developer', 'reviewer', 'tester', 'architect', 'coordinator'));
