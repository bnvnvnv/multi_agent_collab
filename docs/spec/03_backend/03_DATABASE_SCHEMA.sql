-- PostgreSQL reference schema for Multi-Agent Collaboration System
-- Version: v0.3
-- Note: This is a reference schema. Production implementation may split migrations.
-- 外键删除策略说明：主表（requirements/features/design_docs/contracts/tasks 等）一律软删除
-- （置 deleted_at），关联表跟随软删除；因此 FK 不使用 ON DELETE CASCADE，
-- 物理删除仅限管理员离线脚本，且必须先删关联表再删主表。

CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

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
    review_isolation TEXT NOT NULL DEFAULT 'api_key',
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
    created_by_account_id UUID REFERENCES accounts(id),
    created_by_api_key_id UUID REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(requirement_id, version)
);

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
    created_by_account_id UUID REFERENCES accounts(id),
    created_by_api_key_id UUID REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(feature_id, version)
);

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
    markdown_snapshot TEXT NOT NULL,
    structured_json_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
    source_versions JSONB NOT NULL DEFAULT '[]'::jsonb,
    change_summary TEXT,
    created_by_account_id UUID REFERENCES accounts(id),
    created_by_api_key_id UUID REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(design_doc_id, version)
);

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
    status TEXT NOT NULL,
    markdown_snapshot TEXT NOT NULL,
    schema_json_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
    change_summary TEXT,
    created_by_account_id UUID REFERENCES accounts(id),
    created_by_api_key_id UUID REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(contract_id, version)
);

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
    contract_version INT NOT NULL,
    relation_type TEXT NOT NULL DEFAULT 'implements',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ, -- 关联表跟随主表软删除
    PRIMARY KEY(task_id, contract_id, contract_version)
);

CREATE TABLE task_versions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    task_id UUID NOT NULL REFERENCES tasks(id),
    version INT NOT NULL,
    markdown_snapshot TEXT NOT NULL,
    structured_json_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
    source_versions JSONB NOT NULL DEFAULT '[]'::jsonb,
    change_summary TEXT,
    created_by_account_id UUID REFERENCES accounts(id),
    created_by_api_key_id UUID REFERENCES api_keys(id),
    created_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(task_id, version)
);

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

CREATE TABLE reviews (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    target_type TEXT NOT NULL,
    target_id UUID NOT NULL,
    target_version INT,
    status TEXT NOT NULL CHECK (status IN ('commented', 'approved', 'changes_requested', 'rejected')), -- 评审结论（canonical 枚举）
    comments TEXT,
    comments_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    reviewed_by_account_id UUID REFERENCES accounts(id),
    reviewed_by_api_key_id UUID REFERENCES api_keys(id),
    reviewed_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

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
