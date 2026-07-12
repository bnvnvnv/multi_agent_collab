-- Phase 0 security hardening: a shared API Key is the minimum self-review isolation boundary.
UPDATE projects SET review_isolation = 'api_key' WHERE review_isolation = 'agent';
ALTER TABLE projects ALTER COLUMN review_isolation SET DEFAULT 'api_key';
