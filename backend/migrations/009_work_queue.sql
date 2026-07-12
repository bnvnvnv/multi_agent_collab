-- 009: 统一任务池（UI 设计系统 §9.1/§9.7，产品决策 D1/D3）
-- 1) projects.review_isolation：自评隔离粒度。D1 确认单账号多 Agent 为一等公民，
--    默认 agent 级——仅禁止"同一 Agent 身份"自评；api_key 级把同 Key 视为同一执行者；
--    account 级为最严（历史行为）。双方都无 Agent 身份时按 Key 比较兜底（见 common/auth.ts）。
ALTER TABLE projects ADD COLUMN review_isolation TEXT NOT NULL DEFAULT 'agent'
    CHECK (review_isolation IN ('agent', 'api_key', 'account'));

-- 2) 每工种提示词模板（D3：领取即拿"上下文 + 提示词"；缺省用内置模板，见 work-queue 模块）
CREATE TABLE project_work_prompts (
    project_id UUID NOT NULL REFERENCES projects(id),
    work_type TEXT NOT NULL CHECK (work_type IN ('dev', 'review', 'test', 'split', 'triage')),
    prompt TEXT NOT NULL,
    updated_by_account_id UUID REFERENCES accounts(id),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (project_id, work_type)
);

-- 3) 轻量工作占用（§9.1）：dev 之外的工种（review/test/split/triage）领取时登记，
--    active 期间该工作项对他人不可领；TTL 到期由读路径置 expired 自动回池。
--    work_key = '<work_type>:<target_id>'，部分唯一索引保证同一工作项同时只有一个活跃占用。
CREATE TABLE work_assignments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    work_type TEXT NOT NULL CHECK (work_type IN ('review', 'test', 'split', 'triage')),
    work_key TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id UUID NOT NULL,
    account_id UUID NOT NULL REFERENCES accounts(id),
    api_key_id UUID REFERENCES api_keys(id),
    agent_id UUID REFERENCES agent_identities(id),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'released', 'expired')),
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uq_work_assignments_active ON work_assignments(project_id, work_key) WHERE status = 'active';
CREATE INDEX idx_work_assignments_project_status ON work_assignments(project_id, status, expires_at);

-- 4) 变更集短编号 CS-n（任务池评审行展示；机制同 008）
ALTER TABLE changesets ADD COLUMN seq INTEGER;
CREATE TRIGGER trg_changesets_seq BEFORE INSERT ON changesets
    FOR EACH ROW EXECUTE FUNCTION assign_project_seq('changeset');
UPDATE changesets t SET seq = s.rn FROM (
    SELECT id, row_number() OVER (PARTITION BY project_id ORDER BY submitted_at, id) AS rn FROM changesets
) s WHERE s.id = t.id;
INSERT INTO project_seq_counters (project_id, entity_type, next_seq)
SELECT project_id, 'changeset', max(seq) + 1 FROM changesets GROUP BY project_id
ON CONFLICT (project_id, entity_type) DO UPDATE SET next_seq = EXCLUDED.next_seq;
ALTER TABLE changesets ALTER COLUMN seq SET NOT NULL;
CREATE UNIQUE INDEX uq_changesets_project_seq ON changesets(project_id, seq);

-- 5) 文档链"最后提交人"补全三元组（D1 隔离粒度需要比对 Key/Agent；
--    此前 approve 只比账户，单账号多 Agent 场景永远自评被拒，链路走不通）
ALTER TABLE requirements ADD COLUMN updated_by_api_key_id UUID REFERENCES api_keys(id),
                         ADD COLUMN updated_by_agent_id UUID REFERENCES agent_identities(id);
ALTER TABLE features     ADD COLUMN updated_by_api_key_id UUID REFERENCES api_keys(id),
                         ADD COLUMN updated_by_agent_id UUID REFERENCES agent_identities(id);
ALTER TABLE design_docs  ADD COLUMN updated_by_api_key_id UUID REFERENCES api_keys(id),
                         ADD COLUMN updated_by_agent_id UUID REFERENCES agent_identities(id);
ALTER TABLE contracts    ADD COLUMN updated_by_api_key_id UUID REFERENCES api_keys(id),
                         ADD COLUMN updated_by_agent_id UUID REFERENCES agent_identities(id);
ALTER TABLE tasks        ADD COLUMN updated_by_api_key_id UUID REFERENCES api_keys(id),
                         ADD COLUMN updated_by_agent_id UUID REFERENCES agent_identities(id);

-- 任务池热路径：按项目态查活跃变更集 / 未完成硬依赖
CREATE INDEX idx_changesets_project_status ON changesets(project_id, status);
