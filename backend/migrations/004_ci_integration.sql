-- 004: CI 集成（docs/spec/03_backend/09_CI_INTEGRATION.md）
-- 项目级 CI 开关 + CI 执行记录表（独立 Runner 身份回报，最新一行为准）

ALTER TABLE projects ADD COLUMN ci_required BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE ci_runs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    changeset_id UUID NOT NULL REFERENCES changesets(id),
    task_id UUID NOT NULL REFERENCES tasks(id),
    status TEXT NOT NULL CHECK (status IN ('running', 'passed', 'failed')),
    run_url TEXT,           -- 外部 CI 系统的执行链接（人类/审计可核对）
    report_hash TEXT,       -- 测试报告/产物哈希（防篡改锚点，本期仅存证）
    summary TEXT,
    logs TEXT,
    checks JSONB NOT NULL DEFAULT '[]'::jsonb, -- [{name, status, durationMs?}]
    reported_by_account_id UUID REFERENCES accounts(id),
    reported_by_api_key_id UUID REFERENCES api_keys(id),
    reported_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_ci_runs_changeset_latest ON ci_runs(changeset_id, created_at DESC);
CREATE INDEX idx_ci_runs_project ON ci_runs(project_id);
