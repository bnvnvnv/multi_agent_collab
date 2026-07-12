-- 028: PostgreSQL-backed fixed-window rate limits shared by every backend replica.
-- Only independently keyed HMAC-SHA256 subject digests are stored. Raw IPs,
-- credentials, API keys, session cookies, and principal identifiers are never persisted here.

CREATE TABLE IF NOT EXISTS rate_limit_windows (
    policy TEXT NOT NULL CHECK (policy ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
    subject_hash CHAR(64) NOT NULL CHECK (subject_hash ~ '^[0-9a-f]{64}$'),
    window_start TIMESTAMPTZ NOT NULL,
    window_seconds INTEGER NOT NULL CHECK (window_seconds BETWEEN 1 AND 604800),
    limit_value INTEGER NOT NULL CHECK (limit_value BETWEEN 1 AND 1000000),
    request_count INTEGER NOT NULL CHECK (request_count BETWEEN 1 AND 1000001),
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (policy, subject_hash, window_start),
    CHECK (expires_at = window_start + make_interval(secs => window_seconds))
);

CREATE INDEX IF NOT EXISTS idx_rate_limit_windows_cleanup
    ON rate_limit_windows (expires_at, policy, subject_hash, window_start);
