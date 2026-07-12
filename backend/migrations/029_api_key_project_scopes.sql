-- API keys are constrained to an explicit project allowlist in addition to account membership.
CREATE TABLE api_key_project_scopes (
    api_key_id UUID NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
    project_id UUID NOT NULL REFERENCES projects(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (api_key_id, project_id)
);

CREATE INDEX idx_api_key_project_scopes_project
  ON api_key_project_scopes(project_id, api_key_id);

-- Preserve access for credentials issued before project allowlists existed. New credentials
-- receive only the project IDs explicitly selected when they are issued.
INSERT INTO api_key_project_scopes (api_key_id, project_id)
SELECT k.id, pm.project_id
  FROM api_keys k
  JOIN project_members pm ON pm.account_id = k.account_id
ON CONFLICT DO NOTHING;
