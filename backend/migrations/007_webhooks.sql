-- 007: 平台级 Webhook 出口（09_CI_INTEGRATION §8）
-- 一石二鸟：向 Jenkins 等外部 CI 推送触发（免轮询），以及把评审等待/打回等事件推给 IM 桥（通知机制）。
CREATE TABLE webhooks (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    url TEXT NOT NULL,
    secret TEXT, -- 非空时投递带 X-Collab-Signature: HMAC-SHA256(body)
    event_prefixes TEXT[] NOT NULL DEFAULT '{}', -- 空=全部；否则 eventType 前缀匹配（如 'changeset.', 'review.'）
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
    created_by_account_id UUID REFERENCES accounts(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX idx_webhooks_project ON webhooks(project_id) WHERE status = 'active';
