-- v0.3 子系统扩展表：测试数据与环境子系统（10 号文档）、任务拆分建议引擎（09 号文档）

-- =========================
-- 测试数据与环境子系统
-- =========================

CREATE TABLE test_data_snapshots (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    test_case_id UUID REFERENCES test_cases(id),
    task_id UUID REFERENCES tasks(id),
    name TEXT NOT NULL,
    description TEXT,
    schema_version TEXT,
    datasets JSONB NOT NULL DEFAULT '[]'::jsonb,
    mocks JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_by_account_id UUID REFERENCES accounts(id),
    created_by_api_key_id UUID REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

CREATE TABLE test_environment_pools (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    name TEXT NOT NULL,
    env_type TEXT NOT NULL DEFAULT 'postgres',
    max_size INT NOT NULL DEFAULT 5,
    config JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE test_environments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    pool_id UUID REFERENCES test_environment_pools(id),
    name TEXT NOT NULL,
    env_type TEXT NOT NULL DEFAULT 'postgres',
    status TEXT NOT NULL DEFAULT 'available'
        CHECK (status IN ('available','in_use','recycling','maintenance','error')),
    tags TEXT[] NOT NULL DEFAULT '{}',
    connection JSONB NOT NULL DEFAULT '{}'::jsonb,
    current_snapshot_id UUID REFERENCES test_data_snapshots(id),
    -- 当前租约（无独立租约表，环境同一时刻至多一个租约）
    leased_by_account_id UUID REFERENCES accounts(id),
    leased_by_api_key_id UUID REFERENCES api_keys(id),
    leased_by_agent_id UUID REFERENCES agent_identities(id),
    leased_for_task_id UUID REFERENCES tasks(id),
    leased_for_test_case_id UUID REFERENCES test_cases(id),
    lease_expires_at TIMESTAMPTZ,
    lease_heartbeat_at TIMESTAMPTZ,
    -- 一次性凭证：每租约期只可获取一次（issued_at 非空则拒绝再次获取），释放/过期即轮换
    credentials JSONB,
    credentials_issued_at TIMESTAMPTZ,
    last_health_check_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX idx_test_environments_status ON test_environments(project_id, status);

CREATE TABLE reproduction_packages (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    test_run_id UUID NOT NULL UNIQUE REFERENCES test_runs(id),
    project_id UUID NOT NULL REFERENCES projects(id),
    snapshot_id UUID REFERENCES test_data_snapshots(id),
    changeset_id UUID REFERENCES changesets(id),
    commit_sha TEXT,
    reproduce_command TEXT,
    environment_config JSONB NOT NULL DEFAULT '{}'::jsonb,
    contents JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by_account_id UUID REFERENCES accounts(id),
    created_by_api_key_id UUID REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE test_data_audit_logs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    environment_id UUID REFERENCES test_environments(id),
    snapshot_id UUID REFERENCES test_data_snapshots(id),
    action TEXT NOT NULL,
    actor_account_id UUID REFERENCES accounts(id),
    actor_api_key_id UUID REFERENCES api_keys(id),
    actor_agent_id UUID REFERENCES agent_identities(id),
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- =========================
-- 任务拆分建议引擎
-- =========================

ALTER TABLE tasks
    ADD COLUMN estimated_complexity TEXT
        CHECK (estimated_complexity IN ('trivial','small','medium','large','epic')),
    ADD COLUMN estimated_hours NUMERIC(6,1),
    ADD COLUMN recommended_agent_type TEXT,
    ADD COLUMN priority_score NUMERIC(5,1),
    ADD COLUMN created_from_template TEXT,
    ADD COLUMN split_reasoning TEXT;

CREATE TABLE task_templates (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    key TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    category TEXT NOT NULL,
    description TEXT,
    goal_template TEXT NOT NULL,
    boundary_template JSONB NOT NULL DEFAULT '{}'::jsonb,
    completion_criteria_template JSONB NOT NULL DEFAULT '[]'::jsonb,
    impact_area_hints JSONB NOT NULL DEFAULT '[]'::jsonb,
    default_estimated_hours NUMERIC(6,1),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
