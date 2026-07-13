-- PostgreSQL reference schema for Multi-Agent Collaboration System
-- Version: v0.4
-- Note: This is a reference schema. Production implementation may split migrations.
-- 主工作流固定为 Requirement analysis/design/split 与逐 Task
-- development/verification/acceptance；Feature 是需求设计产物，不是主画布阶段。
-- 外键删除策略说明：主表（requirements/features/design_docs/contracts/tasks 等）一律软删除
-- （置 deleted_at），关联表跟随软删除；因此 FK 不使用 ON DELETE CASCADE，
-- 物理删除仅限管理员离线脚本，且必须先删关联表再删主表。

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";
CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- 所有可评审 Revision 由数据库计算内容哈希，并以 append-only 方式保存。
CREATE FUNCTION workflow_revision_content_hash(row_data JSONB)
RETURNS TEXT
LANGUAGE SQL
IMMUTABLE
STRICT
AS $$
    SELECT 'sha256:' || encode(
        digest(
            (row_data - ARRAY[
                'id', 'content_hash', 'created_by_account_id', 'created_by_api_key_id',
                'created_by_agent_id', 'created_at'
            ]::TEXT[])::TEXT,
            'sha256'
        ),
        'hex'
    );
$$;

CREATE FUNCTION set_workflow_revision_content_hash()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.content_hash := workflow_revision_content_hash(to_jsonb(NEW));
    RETURN NEW;
END;
$$;

CREATE FUNCTION reject_workflow_revision_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME USING ERRCODE = '55000';
END;
$$;

-- =========================
-- Identity
-- =========================

CREATE TABLE accounts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    display_name TEXT NOT NULL,
    email TEXT UNIQUE,
    password_hash TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    account_id UUID NOT NULL REFERENCES accounts(id),
    name TEXT NOT NULL,
    key_hash TEXT NOT NULL,
    scopes TEXT[] NOT NULL DEFAULT '{}',
    status TEXT NOT NULL DEFAULT 'active',
    expires_at TIMESTAMPTZ,
    last_used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    revoked_at TIMESTAMPTZ
);

CREATE TABLE agent_identities (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    account_id UUID NOT NULL REFERENCES accounts(id),
    api_key_id UUID REFERENCES api_keys(id),
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    version TEXT,
    workspace TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- =========================
-- Project
-- =========================

CREATE TABLE projects (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    name TEXT NOT NULL,
    description TEXT,
    status TEXT NOT NULL DEFAULT 'active',
    review_isolation TEXT NOT NULL DEFAULT 'api_key'
        CHECK (review_isolation IN ('agent', 'api_key', 'account')),
    ci_required BOOLEAN NOT NULL DEFAULT false,
    ci_policy_revision BIGINT NOT NULL DEFAULT 0 CHECK (ci_policy_revision >= 0),
    machine_acceptance_required BOOLEAN NOT NULL DEFAULT false,
    created_by_account_id UUID REFERENCES accounts(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE project_members (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    account_id UUID NOT NULL REFERENCES accounts(id),
    role TEXT NOT NULL DEFAULT 'viewer',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(project_id, account_id)
);

CREATE TABLE repositories (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    name TEXT NOT NULL,
    git_url TEXT NOT NULL,
    default_branch TEXT NOT NULL DEFAULT 'main',
    description TEXT,
    code_map JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE project_work_prompts (
    project_id UUID NOT NULL REFERENCES projects(id),
    work_type TEXT NOT NULL CHECK (work_type IN (
        'analysis', 'design', 'dev', 'review', 'test', 'acceptance', 'split', 'triage'
    )),
    prompt TEXT NOT NULL,
    updated_by_account_id UUID REFERENCES accounts(id),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY(project_id, work_type)
);

-- Agent 对任一流程节点领取的是工作占用，不等同于产品中的开发 Task。
-- 开发使用 task_leases；其余执行和对抗评审使用本表。review work_key 必须包含 ReviewRound id。
CREATE TABLE work_assignments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    work_type TEXT NOT NULL CHECK (work_type IN (
        'analysis', 'design', 'review', 'test', 'acceptance', 'split', 'triage'
    )),
    work_key TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id UUID NOT NULL,
    account_id UUID NOT NULL REFERENCES accounts(id),
    api_key_id UUID REFERENCES api_keys(id),
    agent_id UUID REFERENCES agent_identities(id),
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'completed', 'released', 'expired')),
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    -- Migrations 043/044 released legacy Feature and ChangeSet review claims; neither is executable work.
    CONSTRAINT work_assignments_no_active_feature_check
        CHECK (target_type <> 'feature' OR status <> 'active'),
    CONSTRAINT work_assignments_no_active_changeset_review_check
        CHECK (target_type <> 'changeset' OR status <> 'active')
);

CREATE UNIQUE INDEX uq_work_assignments_active
    ON work_assignments(project_id, work_key) WHERE status = 'active';
CREATE INDEX idx_work_assignments_project_status
    ON work_assignments(project_id, status, expires_at);

-- =========================
-- Requirement & Feature
-- =========================

CREATE TABLE requirements (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    title TEXT NOT NULL,
    summary TEXT,
    markdown TEXT NOT NULL DEFAULT '',
    structured_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    -- 需求状态（canonical 枚举，见 02_architecture/04_STATUS_MACHINES.md v0.2）
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN (
        'draft', 'clarifying', 'submitted_for_review', 'changes_requested',
        'ready_for_design', 'designing', 'ready_for_dev', 'developing',
        'verifying', 'done', 'problem', 'blocked', 'archived'
    )),
    priority TEXT NOT NULL DEFAULT 'medium',
    version INT NOT NULL DEFAULT 1,
    created_by_account_id UUID REFERENCES accounts(id),
    created_by_api_key_id UUID REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    updated_by_account_id UUID REFERENCES accounts(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

CREATE TABLE requirement_versions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    requirement_id UUID NOT NULL REFERENCES requirements(id),
    version INT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT,
    markdown_snapshot TEXT NOT NULL,
    structured_json_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
    change_summary TEXT,
    content_hash TEXT NOT NULL CHECK (content_hash ~ '^sha256:[0-9a-f]{64}$'),
    created_by_account_id UUID REFERENCES accounts(id),
    created_by_api_key_id UUID REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(requirement_id, version)
);

CREATE TRIGGER requirement_versions_set_content_hash
    BEFORE INSERT ON requirement_versions
    FOR EACH ROW EXECUTE FUNCTION set_workflow_revision_content_hash();
CREATE TRIGGER requirement_versions_reject_mutation
    BEFORE UPDATE OR DELETE OR TRUNCATE ON requirement_versions
    FOR EACH STATEMENT EXECUTE FUNCTION reject_workflow_revision_mutation();

CREATE TABLE requirement_repositories (
    requirement_id UUID NOT NULL REFERENCES requirements(id),
    repository_id UUID NOT NULL REFERENCES repositories(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ, -- 关联表跟随主表软删除
    PRIMARY KEY(requirement_id, repository_id)
);

CREATE TABLE features (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    title TEXT NOT NULL,
    summary TEXT,
    markdown TEXT NOT NULL DEFAULT '',
    structured_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    -- 功能点状态（canonical 枚举）
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN (
        'draft', 'ready_for_design', 'designing', 'design_reviewing',
        'design_approved', 'task_splitting', 'developing', 'verifying',
        'done', 'problem', 'blocked', 'deprecated'
    )),
    version INT NOT NULL DEFAULT 1,
    created_by_account_id UUID REFERENCES accounts(id),
    created_by_api_key_id UUID REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    updated_by_account_id UUID REFERENCES accounts(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

CREATE TABLE requirement_features (
    requirement_id UUID NOT NULL REFERENCES requirements(id),
    feature_id UUID NOT NULL REFERENCES features(id),
    acceptance_criteria_ids TEXT[] NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ, -- 关联表跟随主表软删除
    PRIMARY KEY(requirement_id, feature_id)
);

CREATE TABLE feature_versions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    feature_id UUID NOT NULL REFERENCES features(id),
    version INT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT,
    markdown_snapshot TEXT NOT NULL,
    structured_json_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
    change_summary TEXT,
    content_hash TEXT NOT NULL CHECK (content_hash ~ '^sha256:[0-9a-f]{64}$'),
    created_by_account_id UUID REFERENCES accounts(id),
    created_by_api_key_id UUID REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(feature_id, version)
);

CREATE TRIGGER feature_versions_set_content_hash
    BEFORE INSERT ON feature_versions
    FOR EACH ROW EXECUTE FUNCTION set_workflow_revision_content_hash();
CREATE TRIGGER feature_versions_reject_mutation
    BEFORE UPDATE OR DELETE OR TRUNCATE ON feature_versions
    FOR EACH STATEMENT EXECUTE FUNCTION reject_workflow_revision_mutation();

-- =========================
-- Design & Contracts
-- =========================

CREATE TABLE design_docs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    title TEXT NOT NULL,
    summary TEXT,
    markdown TEXT NOT NULL DEFAULT '',
    structured_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    -- 设计文档状态（canonical 枚举）
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN (
        'draft', 'submitted_for_review', 'changes_requested', 'approved',
        'frozen', 'change_pending', 'deprecated'
    )),
    version INT NOT NULL DEFAULT 1,
    created_by_account_id UUID REFERENCES accounts(id),
    created_by_api_key_id UUID REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    updated_by_account_id UUID REFERENCES accounts(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

CREATE TABLE feature_design_docs (
    feature_id UUID NOT NULL REFERENCES features(id),
    design_doc_id UUID NOT NULL REFERENCES design_docs(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ, -- 关联表跟随主表软删除
    PRIMARY KEY(feature_id, design_doc_id)
);

CREATE TABLE design_versions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    design_doc_id UUID NOT NULL REFERENCES design_docs(id),
    version INT NOT NULL,
    title_snapshot TEXT NOT NULL,
    summary_snapshot TEXT,
    markdown_snapshot TEXT NOT NULL,
    structured_json_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
    source_versions JSONB NOT NULL DEFAULT '[]'::jsonb,
    change_summary TEXT,
    content_hash TEXT NOT NULL CHECK (content_hash ~ '^sha256:[0-9a-f]{64}$'),
    created_by_account_id UUID REFERENCES accounts(id),
    created_by_api_key_id UUID REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(design_doc_id, version)
);

CREATE TRIGGER design_versions_set_content_hash
    BEFORE INSERT ON design_versions
    FOR EACH ROW EXECUTE FUNCTION set_workflow_revision_content_hash();
CREATE TRIGGER design_versions_reject_mutation
    BEFORE UPDATE OR DELETE OR TRUNCATE ON design_versions
    FOR EACH STATEMENT EXECUTE FUNCTION reject_workflow_revision_mutation();

CREATE TABLE contracts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    design_doc_id UUID REFERENCES design_docs(id),
    contract_type TEXT NOT NULL CHECK (contract_type IN ('api', 'data', 'page', 'job', 'integration')), -- 契约类型：api、data、page、job、integration
    name TEXT NOT NULL,
    -- 契约状态（canonical 枚举）
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN (
        'draft', 'reviewing', 'changes_requested', 'approved',
        'frozen', 'change_pending', 'deprecated'
    )),
    version INT NOT NULL DEFAULT 1,
    markdown TEXT NOT NULL DEFAULT '',
    schema_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_by_account_id UUID REFERENCES accounts(id),
    created_by_api_key_id UUID REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    updated_by_account_id UUID REFERENCES accounts(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

CREATE TABLE contract_versions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    contract_id UUID NOT NULL REFERENCES contracts(id),
    version INT NOT NULL,
    name_snapshot TEXT NOT NULL,
    contract_type_snapshot TEXT NOT NULL CHECK (contract_type_snapshot IN (
        'api', 'data', 'page', 'job', 'integration'
    )),
    design_doc_id_snapshot UUID,
    status TEXT NOT NULL,
    markdown_snapshot TEXT NOT NULL,
    schema_json_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
    change_summary TEXT,
    content_hash TEXT NOT NULL CHECK (content_hash ~ '^sha256:[0-9a-f]{64}$'),
    created_by_account_id UUID REFERENCES accounts(id),
    created_by_api_key_id UUID REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(contract_id, version),
    CONSTRAINT uq_contract_versions_contract_id_id UNIQUE(contract_id, id)
);

CREATE TRIGGER contract_versions_set_content_hash
    BEFORE INSERT ON contract_versions
    FOR EACH ROW EXECUTE FUNCTION set_workflow_revision_content_hash();
CREATE TRIGGER contract_versions_reject_mutation
    BEFORE UPDATE OR DELETE OR TRUNCATE ON contract_versions
    FOR EACH STATEMENT EXECUTE FUNCTION reject_workflow_revision_mutation();

CREATE TABLE contract_baselines (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    contract_id UUID NOT NULL REFERENCES contracts(id),
    contract_version_id UUID NOT NULL,
    baseline_number INT NOT NULL CHECK (baseline_number > 0),
    content_hash TEXT NOT NULL CHECK (content_hash ~ '^sha256:[0-9a-f]{64}$'),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'superseded')),
    frozen_by_account_id UUID REFERENCES accounts(id),
    frozen_by_api_key_id UUID REFERENCES api_keys(id),
    frozen_by_agent_id UUID REFERENCES agent_identities(id),
    frozen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT fk_contract_baselines_version
        FOREIGN KEY (contract_id, contract_version_id)
        REFERENCES contract_versions(contract_id, id),
    UNIQUE(contract_id, contract_version_id),
    UNIQUE(contract_id, baseline_number),
    UNIQUE(contract_id, id)
);

CREATE UNIQUE INDEX uq_contract_baselines_active
    ON contract_baselines(contract_id) WHERE status = 'active';
CREATE INDEX idx_contract_baselines_version ON contract_baselines(contract_version_id);

ALTER TABLE contracts ADD COLUMN active_baseline_id UUID;
ALTER TABLE contracts
    ADD CONSTRAINT fk_contracts_active_baseline
        FOREIGN KEY (id, active_baseline_id)
        REFERENCES contract_baselines(contract_id, id)
        DEFERRABLE INITIALLY DEFERRED;

-- =========================
-- Task
-- =========================

CREATE TABLE tasks (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    title TEXT NOT NULL,
    summary TEXT,
    markdown TEXT NOT NULL DEFAULT '',
    structured_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    goal TEXT,
    boundary_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    completion_criteria JSONB NOT NULL DEFAULT '[]'::jsonb,
    test_requirements_json JSONB NOT NULL DEFAULT '[]'::jsonb, -- 测试要求（领域模型要求）
    deliverables_json JSONB NOT NULL DEFAULT '[]'::jsonb, -- 交付物清单（领域模型要求）
    -- 任务状态（canonical 枚举）
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN (
        'draft', 'submitted_for_review', 'changes_requested', 'ready',
        'claimed', 'in_progress', 'changeset_submitted', 'ci_running',
        'code_reviewing', 'testing', 'test_failed', 'review_failed',
        'passed', 'done', 'blocked', 'context_stale'
    )),
    -- 进入 blocked/context_stale 前的状态，解除后恢复
    previous_status TEXT CHECK (previous_status IN (
        'draft', 'submitted_for_review', 'changes_requested', 'ready',
        'claimed', 'in_progress', 'changeset_submitted', 'ci_running',
        'code_reviewing', 'testing', 'test_failed', 'review_failed',
        'passed', 'done', 'blocked', 'context_stale'
    )),
    priority TEXT NOT NULL DEFAULT 'medium',
    version INT NOT NULL DEFAULT 1,
    created_by_account_id UUID REFERENCES accounts(id),
    created_by_api_key_id UUID REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    updated_by_account_id UUID REFERENCES accounts(id),
    assignee_account_id UUID REFERENCES accounts(id),
    assignee_api_key_id UUID REFERENCES api_keys(id),
    assignee_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

CREATE TABLE feature_tasks (
    feature_id UUID NOT NULL REFERENCES features(id),
    task_id UUID NOT NULL REFERENCES tasks(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ, -- 关联表跟随主表软删除
    PRIMARY KEY(feature_id, task_id)
);

CREATE TABLE task_requirements (
    task_id UUID NOT NULL REFERENCES tasks(id),
    requirement_id UUID NOT NULL REFERENCES requirements(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ, -- 关联表跟随主表软删除
    PRIMARY KEY(task_id, requirement_id)
);

CREATE TABLE task_design_docs (
    task_id UUID NOT NULL REFERENCES tasks(id),
    design_doc_id UUID NOT NULL REFERENCES design_docs(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ, -- 关联表跟随主表软删除
    PRIMARY KEY(task_id, design_doc_id)
);

CREATE TABLE task_contract_links (
    task_id UUID NOT NULL REFERENCES tasks(id),
    contract_id UUID NOT NULL REFERENCES contracts(id),
    baseline_id UUID NOT NULL,
    relation_type TEXT NOT NULL DEFAULT 'implements',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ, -- 关联表跟随主表软删除
    CONSTRAINT fk_task_contract_links_baseline
        FOREIGN KEY (contract_id, baseline_id)
        REFERENCES contract_baselines(contract_id, id),
    PRIMARY KEY(task_id, contract_id, baseline_id)
);

CREATE INDEX idx_task_contract_links_baseline ON task_contract_links(baseline_id);

CREATE TABLE task_versions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    task_id UUID NOT NULL REFERENCES tasks(id),
    version INT NOT NULL,
    markdown_snapshot TEXT NOT NULL,
    structured_json_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
    source_versions JSONB NOT NULL DEFAULT '[]'::jsonb,
    change_summary TEXT,
    content_hash TEXT NOT NULL CHECK (content_hash ~ '^sha256:[0-9a-f]{64}$'),
    created_by_account_id UUID REFERENCES accounts(id),
    created_by_api_key_id UUID REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(task_id, version)
);

CREATE TRIGGER task_versions_set_content_hash
    BEFORE INSERT ON task_versions
    FOR EACH ROW EXECUTE FUNCTION set_workflow_revision_content_hash();
CREATE TRIGGER task_versions_reject_mutation
    BEFORE UPDATE OR DELETE OR TRUNCATE ON task_versions
    FOR EACH STATEMENT EXECUTE FUNCTION reject_workflow_revision_mutation();

CREATE TABLE impact_areas (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    task_id UUID NOT NULL REFERENCES tasks(id),
    area_type TEXT NOT NULL, -- api, class, table, page, job, config, path
    area_key TEXT NOT NULL,
    change_type TEXT NOT NULL DEFAULT 'modify', -- create, modify, delete, read
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE task_dependencies (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    source_task_id UUID NOT NULL REFERENCES tasks(id),
    target_task_id UUID NOT NULL REFERENCES tasks(id),
    relation_type TEXT NOT NULL, -- depends_on, blocks, conflicts_with, relates_to, duplicates
    description TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(source_task_id, target_task_id, relation_type)
);

CREATE TABLE task_leases (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    task_id UUID NOT NULL REFERENCES tasks(id),
    account_id UUID NOT NULL REFERENCES accounts(id),
    api_key_id UUID REFERENCES api_keys(id),
    agent_id UUID REFERENCES agent_identities(id),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'released', 'expired')),
    locked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL
);

-- 同一任务同一时刻至多一个有效租约
CREATE UNIQUE INDEX uq_task_leases_active_task ON task_leases(task_id) WHERE status = 'active';

CREATE TABLE context_snapshots (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    task_id UUID NOT NULL REFERENCES tasks(id),
    snapshot_json JSONB NOT NULL,
    is_stale BOOLEAN NOT NULL DEFAULT false,
    created_by_account_id UUID REFERENCES accounts(id),
    created_by_api_key_id UUID REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- =========================
-- ChangeSet
-- =========================

CREATE TABLE changesets (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    task_id UUID NOT NULL REFERENCES tasks(id),
    repository_id UUID REFERENCES repositories(id),
    context_snapshot_id UUID REFERENCES context_snapshots(id),
    branch TEXT,
    diff_summary TEXT,
    changed_files JSONB NOT NULL DEFAULT '[]'::jsonb, -- 变更文件列表（超范围检查输入）
    changed_areas JSONB NOT NULL DEFAULT '[]'::jsonb, -- 变更影响范围列表（超范围检查输入）
    -- ChangeSet 状态（canonical 枚举），默认 created
    status TEXT NOT NULL DEFAULT 'created' CHECK (status IN (
        'created', 'submitted', 'ci_running', 'ci_failed', 'ci_passed',
        'code_reviewing', 'changes_requested', 'approved', 'superseded'
    )),
    ci_status TEXT,
    -- 评审状态
    review_status TEXT NOT NULL DEFAULT 'pending' CHECK (review_status IN (
        'pending', 'commented', 'approved', 'changes_requested', 'rejected'
    )),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    submitted_by_account_id UUID REFERENCES accounts(id),
    submitted_by_api_key_id UUID REFERENCES api_keys(id),
    submitted_by_agent_id UUID REFERENCES agent_identities(id),
    submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now() -- 通用字段补齐
);

CREATE TABLE commit_records (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    changeset_id UUID NOT NULL REFERENCES changesets(id),
    repository_id UUID REFERENCES repositories(id),
    commit_sha TEXT NOT NULL,
    commit_message TEXT,
    author_name TEXT,
    committed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(changeset_id, commit_sha)
);

CREATE TABLE pull_request_records (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    changeset_id UUID NOT NULL REFERENCES changesets(id),
    provider TEXT,
    url TEXT NOT NULL,
    title TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- =========================
-- Test
-- =========================

CREATE TABLE test_plans (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    requirement_id UUID REFERENCES requirements(id),
    feature_id UUID REFERENCES features(id),
    title TEXT NOT NULL,
    markdown TEXT NOT NULL DEFAULT '',
    structured_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    status TEXT NOT NULL DEFAULT 'draft',
    -- 通用字段补齐
    created_by_account_id UUID REFERENCES accounts(id),
    created_by_api_key_id UUID REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
);

CREATE TABLE test_cases (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    task_id UUID REFERENCES tasks(id),
    requirement_id UUID REFERENCES requirements(id),
    feature_id UUID REFERENCES features(id),
    acceptance_criteria_id TEXT,
    title TEXT NOT NULL,
    description TEXT,
    preconditions TEXT,
    steps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    expected_result TEXT,
    priority TEXT NOT NULL DEFAULT 'medium',
    is_required BOOLEAN NOT NULL DEFAULT true,
    status TEXT NOT NULL DEFAULT 'active',
    created_by_account_id UUID REFERENCES accounts(id),
    created_by_api_key_id UUID REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE test_runs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    test_case_id UUID NOT NULL REFERENCES test_cases(id),
    task_id UUID REFERENCES tasks(id),
    changeset_id UUID REFERENCES changesets(id),
    status TEXT NOT NULL CHECK (status IN ('passed', 'failed', 'blocked', 'skipped')), -- 测试执行状态（canonical 枚举）
    actual_result TEXT,
    failure_reason TEXT,
    reproduce_command TEXT,
    environment TEXT,
    logs TEXT,
    executed_by_account_id UUID REFERENCES accounts(id),
    executed_by_api_key_id UUID REFERENCES api_keys(id),
    executed_by_agent_id UUID REFERENCES agent_identities(id),
    executed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE test_evidences (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    test_run_id UUID NOT NULL REFERENCES test_runs(id),
    evidence_type TEXT NOT NULL, -- log, screenshot, file, url
    uri TEXT,
    content_text TEXT,
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- =========================
-- Review / Issue / Change
-- =========================

-- 一个 ReviewRound 永久绑定一个真实目标、阶段和不可变 Revision。
-- target_stage=NULL 用于普通文档、原生 Requirement analysis，以及历史 TaskContract/ChangeSet 评审数据。
CREATE TABLE review_rounds (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    target_type TEXT NOT NULL CHECK (target_type IN (
        'requirement', 'feature', 'design_doc', 'contract', 'task', 'changeset'
    )),
    target_id UUID NOT NULL,
    target_stage TEXT,
    revision_id UUID NOT NULL,
    revision_number INT NOT NULL CHECK (revision_number > 0),
    round_number INT NOT NULL CHECK (round_number > 0),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN (
        'open', 'approved', 'changes_requested', 'rejected', 'superseded'
    )),
    submitted_by_account_id UUID REFERENCES accounts(id),
    submitted_by_api_key_id UUID REFERENCES api_keys(id),
    submitted_by_agent_id UUID REFERENCES agent_identities(id),
    submitted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    closed_at TIMESTAMPTZ,
    CONSTRAINT review_rounds_target_stage_check CHECK (
        (target_type = 'feature' AND target_stage IN (
            'feature', 'design', 'development', 'verification', 'acceptance'
        ))
        OR (target_type = 'requirement' AND (
            target_stage IS NULL OR target_stage IN ('analysis', 'design', 'split')
        ))
        OR (target_type = 'task' AND (
            target_stage IS NULL OR target_stage IN ('development', 'verification', 'acceptance')
        ))
        OR (target_type NOT IN ('feature', 'requirement', 'task') AND target_stage IS NULL)
    ),
    CONSTRAINT review_rounds_closed_state_check CHECK (
        (status = 'open' AND closed_at IS NULL)
        OR (status <> 'open' AND closed_at IS NOT NULL)
    ),
    -- Migration 043 closed legacy Feature rounds and permanently retired that write path.
    CONSTRAINT review_rounds_no_open_feature_stage_check CHECK (
        target_type <> 'feature' OR status <> 'open'
    )
);

-- Migration 044: 已关闭历史 ChangeSet round 可读，但任何新写/更新都不能再以 ChangeSet 为评审目标。
ALTER TABLE review_rounds
    ADD CONSTRAINT review_rounds_no_changeset_review_check
    CHECK (target_type <> 'changeset') NOT VALID;

CREATE UNIQUE INDEX uq_review_rounds_target_stage_round
    ON review_rounds(target_type, target_id, COALESCE(target_stage, ''), round_number);
CREATE UNIQUE INDEX uq_review_rounds_open_target_stage
    ON review_rounds(target_type, target_id, COALESCE(target_stage, ''))
    WHERE status = 'open';
CREATE INDEX idx_review_rounds_project_submitted
    ON review_rounds(project_id, submitted_at DESC);
CREATE INDEX idx_review_rounds_revision
    ON review_rounds(target_type, target_id, COALESCE(target_stage, ''), revision_number);

-- 旧 Feature stage 表/行只供历史审计读取；服务端不再创建 Revision、Round、整改或复核事实。
CREATE TABLE feature_stage_revisions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    feature_id UUID NOT NULL REFERENCES features(id),
    stage TEXT NOT NULL CHECK (stage IN (
        'feature', 'design', 'development', 'verification', 'acceptance'
    )),
    revision_number INT NOT NULL CHECK (revision_number > 0),
    basis_review_round_id UUID REFERENCES review_rounds(id),
    snapshot_json JSONB NOT NULL,
    evidence_hash TEXT NOT NULL CHECK (evidence_hash ~ '^sha256:[0-9a-f]{64}$'),
    content_hash TEXT NOT NULL CHECK (content_hash ~ '^sha256:[0-9a-f]{64}$'),
    contributor_principals_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_by_account_id UUID NOT NULL REFERENCES accounts(id),
    created_by_api_key_id UUID NOT NULL REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT feature_stage_revisions_basis_check CHECK (
        (stage = 'feature' AND basis_review_round_id IS NULL)
        OR (stage <> 'feature' AND basis_review_round_id IS NOT NULL)
    ),
    CONSTRAINT feature_stage_revision_contributors_array_check CHECK (
        jsonb_typeof(contributor_principals_json) = 'array'
    ),
    UNIQUE(feature_id, stage, revision_number)
);

CREATE INDEX idx_feature_stage_revisions_feature_stage
    ON feature_stage_revisions(feature_id, stage, revision_number DESC);
CREATE INDEX idx_feature_stage_revisions_project_created
    ON feature_stage_revisions(project_id, created_at DESC);
CREATE TRIGGER feature_stage_revisions_set_content_hash
    BEFORE INSERT ON feature_stage_revisions
    FOR EACH ROW EXECUTE FUNCTION set_workflow_revision_content_hash();
CREATE TRIGGER feature_stage_revisions_reject_mutation
    BEFORE UPDATE OR DELETE OR TRUNCATE ON feature_stage_revisions
    FOR EACH STATEMENT EXECUTE FUNCTION reject_workflow_revision_mutation();

-- 六阶段主流程的 canonical Revision：前三阶段属于 Requirement，后三阶段逐 Task 独立存在。
CREATE TABLE workflow_stage_revisions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    scope_type TEXT NOT NULL CHECK (scope_type IN ('requirement', 'task')),
    scope_id UUID NOT NULL,
    stage TEXT NOT NULL,
    revision_number INT NOT NULL CHECK (revision_number > 0),
    snapshot_json JSONB NOT NULL,
    evidence_hash TEXT NOT NULL CHECK (evidence_hash ~ '^sha256:[0-9a-f]{64}$'),
    content_hash TEXT NOT NULL CHECK (content_hash ~ '^sha256:[0-9a-f]{64}$'),
    contributor_principals_json JSONB NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(contributor_principals_json) = 'array'),
    created_by_account_id UUID NOT NULL REFERENCES accounts(id),
    created_by_api_key_id UUID NOT NULL REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT workflow_stage_revisions_scope_stage_check CHECK (
        (scope_type = 'requirement' AND stage IN ('analysis', 'design', 'split'))
        OR (scope_type = 'task' AND stage IN ('development', 'verification', 'acceptance'))
    ),
    UNIQUE(scope_type, scope_id, stage, revision_number)
);

-- 一条阶段 Revision 可绑定多个当前有效前序批准，例如共享 Task 绑定多个 Requirement split。
CREATE TABLE workflow_stage_revision_bases (
    revision_id UUID NOT NULL REFERENCES workflow_stage_revisions(id),
    basis_review_round_id UUID NOT NULL REFERENCES review_rounds(id),
    ordinal INT NOT NULL CHECK (ordinal > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY(revision_id, basis_review_round_id),
    UNIQUE(revision_id, ordinal)
);

CREATE INDEX idx_workflow_stage_revisions_scope_stage
    ON workflow_stage_revisions(scope_type, scope_id, stage, revision_number DESC);
CREATE INDEX idx_workflow_stage_revisions_project_created
    ON workflow_stage_revisions(project_id, created_at DESC);
CREATE INDEX idx_workflow_stage_revision_bases_round
    ON workflow_stage_revision_bases(basis_review_round_id);
CREATE TRIGGER workflow_stage_revisions_set_content_hash
    BEFORE INSERT ON workflow_stage_revisions
    FOR EACH ROW EXECUTE FUNCTION set_workflow_revision_content_hash();
CREATE TRIGGER workflow_stage_revisions_reject_mutation
    BEFORE UPDATE OR DELETE OR TRUNCATE ON workflow_stage_revisions
    FOR EACH STATEMENT EXECUTE FUNCTION reject_workflow_revision_mutation();
CREATE TRIGGER workflow_stage_revision_bases_reject_mutation
    BEFORE UPDATE OR DELETE OR TRUNCATE ON workflow_stage_revision_bases
    FOR EACH STATEMENT EXECUTE FUNCTION reject_workflow_revision_mutation();

CREATE TABLE reviews (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    review_round_id UUID REFERENCES review_rounds(id),
    target_type TEXT NOT NULL,
    target_id UUID NOT NULL,
    target_stage TEXT,
    target_version INT,
    status TEXT NOT NULL CHECK (status IN ('commented', 'approved', 'changes_requested', 'rejected')), -- 评审结论（canonical 枚举）
    comments TEXT,
    comments_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    reviewed_by_account_id UUID REFERENCES accounts(id),
    reviewed_by_api_key_id UUID REFERENCES api_keys(id),
    reviewed_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT reviews_target_stage_check CHECK (
        (target_type = 'feature' AND target_stage IN (
            'feature', 'design', 'development', 'verification', 'acceptance'
        ))
        OR (target_type = 'requirement' AND (
            target_stage IS NULL OR target_stage IN ('analysis', 'design', 'split')
        ))
        OR (target_type = 'task' AND (
            target_stage IS NULL OR target_stage IN ('development', 'verification', 'acceptance')
        ))
        OR (target_type NOT IN ('feature', 'requirement', 'task') AND target_stage IS NULL)
    )
);

CREATE INDEX idx_reviews_review_round ON reviews(review_round_id);
CREATE INDEX idx_reviews_feature_stage
    ON reviews(target_id, target_stage, created_at DESC)
    WHERE target_type = 'feature';

CREATE FUNCTION validate_workflow_stage_revision_scope()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.scope_type = 'requirement' AND NOT EXISTS (
        SELECT 1 FROM requirements requirement
         WHERE requirement.id = NEW.scope_id AND requirement.project_id = NEW.project_id
           AND requirement.deleted_at IS NULL
    ) THEN
        RAISE EXCEPTION 'workflow stage Requirement does not belong to project' USING ERRCODE = '23503';
    END IF;
    IF NEW.scope_type = 'task' AND NOT EXISTS (
        SELECT 1 FROM tasks task
         WHERE task.id = NEW.scope_id AND task.project_id = NEW.project_id AND task.deleted_at IS NULL
    ) THEN
        RAISE EXCEPTION 'workflow stage Task does not belong to project' USING ERRCODE = '23503';
    END IF;
    RETURN NEW;
END;
$$;

CREATE FUNCTION validate_workflow_stage_revision_basis()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    revision workflow_stage_revisions%ROWTYPE;
BEGIN
    SELECT * INTO revision FROM workflow_stage_revisions WHERE id = NEW.revision_id;
    IF NOT EXISTS (
        SELECT 1 FROM review_rounds basis
         WHERE basis.id = NEW.basis_review_round_id
           AND basis.project_id = revision.project_id
           AND basis.status = 'approved'
           AND (
             (revision.scope_type = 'requirement' AND revision.stage = 'design'
               AND basis.target_type = 'requirement' AND basis.target_id = revision.scope_id
               AND basis.target_stage IS NULL)
             OR
             (revision.scope_type = 'requirement' AND revision.stage = 'split'
               AND basis.target_type = 'requirement' AND basis.target_id = revision.scope_id
               AND basis.target_stage = 'design')
             OR
             (revision.scope_type = 'task' AND revision.stage = 'development'
               AND basis.target_type = 'requirement' AND basis.target_stage = 'split'
               AND EXISTS (
                 SELECT 1 FROM task_requirements direct_link
                  WHERE direct_link.task_id = revision.scope_id
                    AND direct_link.requirement_id = basis.target_id AND direct_link.deleted_at IS NULL
                 UNION ALL
                 SELECT 1 FROM feature_tasks feature_task
                 JOIN requirement_features requirement_feature
                   ON requirement_feature.feature_id = feature_task.feature_id
                  AND requirement_feature.requirement_id = basis.target_id
                  AND requirement_feature.deleted_at IS NULL
                  WHERE feature_task.task_id = revision.scope_id AND feature_task.deleted_at IS NULL
               ))
             OR
             (revision.scope_type = 'task' AND revision.stage = 'verification'
               AND basis.target_type = 'task' AND basis.target_id = revision.scope_id
               AND basis.target_stage = 'development')
             OR
             (revision.scope_type = 'task' AND revision.stage = 'acceptance'
               AND basis.target_type = 'task' AND basis.target_id = revision.scope_id
               AND basis.target_stage = 'verification')
           )
    ) THEN
        RAISE EXCEPTION 'workflow stage basis is not an approved predecessor round'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER workflow_stage_revisions_validate_scope
    BEFORE INSERT ON workflow_stage_revisions
    FOR EACH ROW EXECUTE FUNCTION validate_workflow_stage_revision_scope();
CREATE TRIGGER workflow_stage_revision_bases_validate
    BEFORE INSERT ON workflow_stage_revision_bases
    FOR EACH ROW EXECUTE FUNCTION validate_workflow_stage_revision_basis();

CREATE FUNCTION validate_review_round_revision()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    revision_matches BOOLEAN := false;
BEGIN
    CASE NEW.target_type
        WHEN 'requirement' THEN
            IF NEW.target_stage IS NULL THEN
                SELECT true INTO revision_matches
                  FROM requirement_versions revision
                  JOIN requirements target ON target.id = revision.requirement_id
                 WHERE revision.id = NEW.revision_id AND revision.requirement_id = NEW.target_id
                   AND revision.version = NEW.revision_number AND target.project_id = NEW.project_id;
            ELSE
                SELECT true INTO revision_matches FROM workflow_stage_revisions revision
                 WHERE revision.id = NEW.revision_id AND revision.project_id = NEW.project_id
                   AND revision.scope_type = 'requirement' AND revision.scope_id = NEW.target_id
                   AND revision.stage = NEW.target_stage AND revision.revision_number = NEW.revision_number;
            END IF;
        WHEN 'design_doc' THEN
            SELECT true INTO revision_matches FROM design_versions revision
            JOIN design_docs target ON target.id = revision.design_doc_id
             WHERE revision.id = NEW.revision_id AND revision.design_doc_id = NEW.target_id
               AND revision.version = NEW.revision_number AND target.project_id = NEW.project_id;
        WHEN 'contract' THEN
            SELECT true INTO revision_matches FROM contract_versions revision
            JOIN contracts target ON target.id = revision.contract_id
             WHERE revision.id = NEW.revision_id AND revision.contract_id = NEW.target_id
               AND revision.version = NEW.revision_number AND target.project_id = NEW.project_id;
        WHEN 'task' THEN
            IF NEW.target_stage IS NULL THEN
                SELECT true INTO revision_matches FROM task_versions revision
                JOIN tasks target ON target.id = revision.task_id
                 WHERE revision.id = NEW.revision_id AND revision.task_id = NEW.target_id
                   AND revision.version = NEW.revision_number AND target.project_id = NEW.project_id;
            ELSE
                SELECT true INTO revision_matches FROM workflow_stage_revisions revision
                 WHERE revision.id = NEW.revision_id AND revision.project_id = NEW.project_id
                   AND revision.scope_type = 'task' AND revision.scope_id = NEW.target_id
                   AND revision.stage = NEW.target_stage AND revision.revision_number = NEW.revision_number;
            END IF;
        WHEN 'changeset' THEN
            SELECT true INTO revision_matches FROM changesets target
             WHERE target.id = NEW.target_id AND NEW.revision_id = target.id
               AND NEW.revision_number = 1 AND target.project_id = NEW.project_id;
        WHEN 'feature' THEN
            SELECT true INTO revision_matches FROM feature_stage_revisions revision
            JOIN features target ON target.id = revision.feature_id
             WHERE revision.id = NEW.revision_id AND revision.feature_id = NEW.target_id
               AND revision.stage = NEW.target_stage AND revision.revision_number = NEW.revision_number
               AND target.project_id = NEW.project_id;
    END CASE;
    IF revision_matches IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'review round revision does not match target/project/stage' USING ERRCODE = '23503';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER review_rounds_validate_revision
    BEFORE INSERT OR UPDATE OF project_id, target_type, target_id, target_stage, revision_id, revision_number
    ON review_rounds
    FOR EACH ROW EXECUTE FUNCTION validate_review_round_revision();

CREATE FUNCTION protect_review_round_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'review_rounds is append-only' USING ERRCODE = '55000';
    END IF;
    IF (to_jsonb(NEW) - ARRAY['status', 'closed_at']::TEXT[])
       <> (to_jsonb(OLD) - ARRAY['status', 'closed_at']::TEXT[]) THEN
        RAISE EXCEPTION 'review round target, revision, number, and submitter are immutable'
            USING ERRCODE = '55000';
    END IF;
    IF to_jsonb(NEW) = to_jsonb(OLD) THEN
        RETURN NEW;
    END IF;
    IF OLD.status = 'open'
       AND NEW.status IN ('approved', 'changes_requested', 'rejected', 'superseded')
       AND NEW.closed_at IS NOT NULL THEN
        RETURN NEW;
    END IF;
    IF OLD.status IN ('approved', 'changes_requested', 'rejected')
       AND NEW.status = 'superseded' AND NEW.closed_at IS NOT NULL THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'invalid review round status transition: % to %', OLD.status, NEW.status
        USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER review_rounds_protect_mutation
    BEFORE UPDATE OR DELETE ON review_rounds
    FOR EACH ROW EXECUTE FUNCTION protect_review_round_mutation();
CREATE TRIGGER review_rounds_reject_truncate
    BEFORE TRUNCATE ON review_rounds
    FOR EACH STATEMENT EXECUTE FUNCTION reject_workflow_revision_mutation();

CREATE FUNCTION validate_review_round_binding()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.review_round_id IS NULL THEN
        RETURN NEW;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM review_rounds round
         WHERE round.id = NEW.review_round_id
           AND round.project_id = NEW.project_id
           AND round.target_type = NEW.target_type
           AND round.target_id = NEW.target_id
           AND round.target_stage IS NOT DISTINCT FROM NEW.target_stage
           AND round.revision_number IS NOT DISTINCT FROM NEW.target_version
    ) THEN
        RAISE EXCEPTION 'review does not match its review round target/revision/stage'
            USING ERRCODE = '23503';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER reviews_validate_round_binding
    BEFORE INSERT OR UPDATE OF project_id, review_round_id, target_type, target_id, target_stage, target_version
    ON reviews
    FOR EACH ROW EXECUTE FUNCTION validate_review_round_binding();

CREATE TABLE issues (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    title TEXT NOT NULL,
    description TEXT,
    source_type TEXT NOT NULL, -- test_run, review, conflict, manual
    source_id UUID,
    severity TEXT NOT NULL DEFAULT 'medium',
    -- Issue 状态（canonical 枚举）
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN (
        'open', 'fixing', 'resolved', 'verified', 'closed',
        'wont_fix', 'duplicate', 'invalid'
    )),
    owner_account_id UUID REFERENCES accounts(id),
    owner_agent_id UUID REFERENCES agent_identities(id),
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    closed_at TIMESTAMPTZ
);

CREATE TABLE issue_links (
    issue_id UUID NOT NULL REFERENCES issues(id),
    target_type TEXT NOT NULL,
    target_id UUID NOT NULL,
    relation_type TEXT NOT NULL DEFAULT 'relates_to',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ, -- 关联表跟随主表软删除
    PRIMARY KEY(issue_id, target_type, target_id, relation_type)
);

-- 普通版本化对象被打回后，新 Revision 的 ReviewRound 显式绑定它所整改的旧 Review Issue。
-- 六阶段节点的 Issue 继续绑定原 scope/stage，并由阶段批准事务写入解决、复核和关闭证据。
CREATE TABLE review_round_issue_remediations (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    review_round_id UUID NOT NULL REFERENCES review_rounds(id),
    issue_id UUID NOT NULL REFERENCES issues(id),
    source_review_id UUID NOT NULL REFERENCES reviews(id),
    target_type TEXT NOT NULL CHECK (target_type IN (
        'requirement', 'design_doc', 'contract', 'task'
    )),
    target_id UUID NOT NULL,
    source_revision_id UUID NOT NULL,
    remediation_revision_id UUID NOT NULL,
    remediation_revision_number INT NOT NULL CHECK (remediation_revision_number > 0),
    remediation_content_hash TEXT NOT NULL
        CHECK (remediation_content_hash ~ '^sha256:[0-9a-f]{64}$'),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(review_round_id, issue_id)
);

CREATE INDEX idx_review_round_issue_remediations_issue
    ON review_round_issue_remediations(issue_id, created_at DESC);
CREATE INDEX idx_review_round_issue_remediations_round
    ON review_round_issue_remediations(review_round_id, issue_id);

CREATE TABLE change_requests (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    title TEXT NOT NULL,
    description TEXT NOT NULL,
    reason TEXT,
    impact_analysis JSONB NOT NULL DEFAULT '{}'::jsonb,
    -- 变更请求状态
    status TEXT NOT NULL DEFAULT 'created' CHECK (status IN (
        'created', 'analyzing', 'accepted', 'rejected',
        'implementing', 'implemented', 'closed'
    )),
    created_by_account_id UUID REFERENCES accounts(id),
    created_by_api_key_id UUID REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE change_request_links (
    change_request_id UUID NOT NULL REFERENCES change_requests(id),
    target_type TEXT NOT NULL,
    target_id UUID NOT NULL,
    relation_type TEXT NOT NULL DEFAULT 'affects',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ, -- 关联表跟随主表软删除
    PRIMARY KEY(change_request_id, target_type, target_id, relation_type)
);

CREATE TABLE decision_records (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    title TEXT NOT NULL,
    context TEXT,
    options_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    decision TEXT NOT NULL,
    consequences TEXT,
    status TEXT NOT NULL DEFAULT 'accepted',
    created_by_account_id UUID REFERENCES accounts(id),
    created_by_api_key_id UUID REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- =========================
-- Conflict（支撑 08_CONFLICT_DETECTION 落库）
-- =========================

CREATE TABLE conflicts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    -- 冲突类型：same_api_modify、same_table_modify、same_class_modify、same_page_modify、
    -- contract_changed、dependency_not_done、migration_conflict、broad_path_overlap
    conflict_type TEXT NOT NULL CHECK (conflict_type IN (
        'same_api_modify', 'same_table_modify', 'same_class_modify', 'same_page_modify',
        'contract_changed', 'dependency_not_done', 'migration_conflict', 'broad_path_overlap'
    )),
    area_type TEXT, -- api, class, table, page, job, config, path
    area_identifier TEXT, -- 冲突影响范围标识，如 POST:/api/orders/{orderId}/pay
    task_ids UUID[] NOT NULL DEFAULT '{}', -- 涉及的任务
    severity TEXT NOT NULL DEFAULT 'medium' CHECK (severity IN ('low', 'medium', 'high', 'critical')),
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'acknowledged', 'resolved')),
    detail JSONB NOT NULL DEFAULT '{}'::jsonb,
    detected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    resolved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- =========================
-- Canvas
-- =========================

CREATE TABLE canvas_views (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    name TEXT NOT NULL,
    view_type TEXT NOT NULL DEFAULT 'requirement',
    root_entity_type TEXT,
    root_entity_id UUID,
    layout_type TEXT NOT NULL DEFAULT 'radial',
    -- 业务事实 revision 与投影算法 version 共同决定物化缓存是否有效。
    materialized_revision BIGINT,
    projection_version BIGINT NOT NULL DEFAULT 0 CHECK (projection_version >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE canvas_nodes (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    canvas_view_id UUID REFERENCES canvas_views(id),
    entity_type TEXT NOT NULL,
    entity_id UUID NOT NULL,
    x NUMERIC NOT NULL DEFAULT 0,
    y NUMERIC NOT NULL DEFAULT 0,
    position_locked BOOLEAN NOT NULL DEFAULT false, -- PATCH/保存布局后锁定；常规投影刷新只重排 false 节点
    width NUMERIC NOT NULL DEFAULT 320,
    height NUMERIC NOT NULL DEFAULT 180,
    collapsed BOOLEAN NOT NULL DEFAULT true,
    visual_status TEXT NOT NULL DEFAULT 'gray',
    z_index INT NOT NULL DEFAULT 0,
    style_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- canvas_view_id 可空时行内 UNIQUE 无法约束 NULL 行，
-- 改用 COALESCE 表达式唯一索引（NULL 视图统一映射为零 UUID 参与唯一性判断）
CREATE UNIQUE INDEX uq_canvas_nodes_view_entity
    ON canvas_nodes (COALESCE(canvas_view_id, '00000000-0000-0000-0000-000000000000'::uuid), entity_type, entity_id);

CREATE TABLE canvas_edges (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    canvas_view_id UUID REFERENCES canvas_views(id),
    source_node_id UUID NOT NULL REFERENCES canvas_nodes(id),
    target_node_id UUID NOT NULL REFERENCES canvas_nodes(id),
    relation_type TEXT NOT NULL,
    label TEXT,
    style_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- =========================
-- Timeline / Audit / Idempotency / Outbox
-- =========================

CREATE TABLE timeline_events (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID REFERENCES projects(id),
    event_type TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id UUID,
    actor_account_id UUID REFERENCES accounts(id),
    actor_api_key_id UUID REFERENCES api_keys(id),
    actor_agent_id UUID REFERENCES agent_identities(id),
    actor_display_name TEXT,
    summary TEXT NOT NULL,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    request_id TEXT,
    idempotency_key TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE audit_logs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID REFERENCES projects(id),
    account_id UUID REFERENCES accounts(id),
    api_key_id UUID REFERENCES api_keys(id),
    agent_id UUID REFERENCES agent_identities(id),
    action TEXT NOT NULL,
    target_type TEXT,
    target_id UUID,
    ip TEXT,
    user_agent TEXT,
    request_id TEXT,
    success BOOLEAN NOT NULL,
    error_code TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE idempotency_records (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    account_id UUID NOT NULL REFERENCES accounts(id), -- 幂等键按账户隔离
    idempotency_key TEXT NOT NULL,
    scope TEXT NOT NULL,
    request_hash TEXT NOT NULL,
    response_snapshot JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    UNIQUE(account_id, idempotency_key, scope)
);

CREATE TABLE event_outbox (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    event_type TEXT NOT NULL,
    payload JSONB NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    retry_count INT NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_at TIMESTAMPTZ
);

-- =========================
-- Indexes
-- =========================

CREATE INDEX idx_requirements_project_status ON requirements(project_id, status);
CREATE INDEX idx_features_project_status ON features(project_id, status);
CREATE INDEX idx_design_docs_project_status ON design_docs(project_id, status);
CREATE INDEX idx_contracts_project_type_status ON contracts(project_id, contract_type, status);
CREATE INDEX idx_tasks_project_status ON tasks(project_id, status);
CREATE INDEX idx_impact_areas_task ON impact_areas(task_id);
CREATE INDEX idx_impact_areas_key ON impact_areas(project_id, area_type, area_key);
CREATE INDEX idx_changesets_task ON changesets(task_id);
CREATE INDEX idx_test_cases_task ON test_cases(task_id);
CREATE INDEX idx_test_runs_task ON test_runs(task_id);
CREATE INDEX idx_reviews_target ON reviews(target_type, target_id, target_version);
CREATE INDEX idx_issues_project_status ON issues(project_id, status);
CREATE INDEX idx_timeline_target ON timeline_events(target_type, target_id, created_at DESC);
CREATE INDEX idx_timeline_project ON timeline_events(project_id, created_at DESC);
-- actor 维度查询（GET /timeline?actorAccountId=...&actorApiKeyId=...）
CREATE INDEX idx_timeline_actor_account ON timeline_events(actor_account_id, created_at DESC);
CREATE INDEX idx_timeline_actor_api_key ON timeline_events(actor_api_key_id, created_at DESC);
CREATE INDEX idx_conflicts_project_status ON conflicts(project_id, status);
CREATE INDEX idx_audit_actor ON audit_logs(account_id, api_key_id, agent_id, created_at DESC);
CREATE INDEX idx_outbox_status ON event_outbox(status, created_at);
