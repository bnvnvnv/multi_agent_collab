-- Browser sessions: raw API keys are exchanged once and never stored by the frontend.
CREATE TABLE human_sessions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    account_id UUID NOT NULL REFERENCES accounts(id),
    api_key_id UUID NOT NULL REFERENCES api_keys(id),
    token_hash TEXT NOT NULL UNIQUE,
    csrf_hash TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked', 'expired')),
    expires_at TIMESTAMPTZ NOT NULL,
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ
);

CREATE INDEX idx_human_sessions_active_token
    ON human_sessions(token_hash, expires_at)
    WHERE status = 'active';
CREATE INDEX idx_human_sessions_account
    ON human_sessions(account_id, created_at DESC);
