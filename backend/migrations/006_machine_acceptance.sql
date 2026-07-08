-- 006: 契约驱动的机器验收（10_MACHINE_ACCEPTANCE）
ALTER TABLE contracts ADD COLUMN machine_verifiable BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE test_cases ADD COLUMN execution_spec JSONB;
ALTER TABLE test_runs ADD COLUMN executed_commit_sha TEXT;
ALTER TABLE test_runs ADD COLUMN machine_evidence JSONB;
ALTER TABLE projects ADD COLUMN machine_acceptance_required BOOLEAN NOT NULL DEFAULT false;
