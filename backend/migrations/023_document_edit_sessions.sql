-- Phase 4: advisory document edit sessions for realtime collaboration.

CREATE TABLE document_edit_sessions (
    id UUID PRIMARY KEY,
    project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    document_type TEXT NOT NULL CHECK (
        document_type IN ('requirement','feature','design_doc','contract','task')
    ),
    document_id UUID NOT NULL,
    editor_account_id UUID NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    editor_api_key_id UUID NOT NULL REFERENCES api_keys(id) ON DELETE CASCADE,
    editor_agent_id UUID REFERENCES agent_identities(id) ON DELETE CASCADE,
    acquired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (expires_at > heartbeat_at)
);

CREATE INDEX idx_document_edit_sessions_project_expiry
    ON document_edit_sessions(project_id, expires_at);
CREATE INDEX idx_document_edit_sessions_target_expiry
    ON document_edit_sessions(project_id, document_type, document_id, expires_at);
CREATE INDEX idx_document_edit_sessions_expiry ON document_edit_sessions(expires_at);
