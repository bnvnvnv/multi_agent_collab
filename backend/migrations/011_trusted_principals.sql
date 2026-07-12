-- Trusted principals: credentials bind identities; request headers are never an identity source.
ALTER TABLE agent_identities
  ADD COLUMN normalized_name TEXT GENERATED ALWAYS AS (lower(btrim(name))) STORED,
  ADD COLUMN status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'suspended', 'retired')),
  ADD COLUMN created_by_account_id UUID REFERENCES accounts(id);

-- Preserve historical actor rows while retiring duplicate active display identities.
WITH duplicates AS (
  SELECT id, row_number() OVER (
    PARTITION BY account_id, lower(btrim(name)) ORDER BY created_at, id
  ) AS position
  FROM agent_identities
)
UPDATE agent_identities ai
SET status = 'retired', updated_at = now()
FROM duplicates d
WHERE ai.id = d.id AND d.position > 1;

CREATE UNIQUE INDEX uq_agent_identities_account_active_name
  ON agent_identities(account_id, normalized_name)
  WHERE status = 'active';

ALTER TABLE api_keys
  ADD COLUMN bound_agent_id UUID REFERENCES agent_identities(id);
CREATE INDEX idx_api_keys_bound_agent ON api_keys(bound_agent_id) WHERE bound_agent_id IS NOT NULL;

-- Legacy keys remain Account principals until an owner explicitly issues a bound Agent key.

CREATE TABLE project_agent_roles (
  project_id UUID NOT NULL REFERENCES projects(id),
  agent_id UUID NOT NULL REFERENCES agent_identities(id),
  role TEXT NOT NULL CHECK (role IN ('developer', 'reviewer', 'tester', 'architect', 'coordinator')),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  assigned_by_account_id UUID REFERENCES accounts(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, agent_id)
);
CREATE INDEX idx_project_agent_roles_agent ON project_agent_roles(agent_id, project_id) WHERE status = 'active';

-- Backfill the current global role only where the owning account is already a project member.
INSERT INTO project_agent_roles (project_id, agent_id, role, assigned_by_account_id)
SELECT pm.project_id, ai.id,
       CASE ai.role
         WHEN 'reviewer' THEN 'reviewer'
         WHEN 'tester' THEN 'tester'
         WHEN 'architect' THEN 'architect'
         WHEN 'coordinator' THEN 'coordinator'
         ELSE 'developer'
       END,
       pm.account_id
FROM project_members pm
JOIN agent_identities ai ON ai.account_id = pm.account_id AND ai.status = 'active'
ON CONFLICT (project_id, agent_id) DO NOTHING;
