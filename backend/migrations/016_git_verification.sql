-- Phase 3: server-side Git verification and trusted ChangeSet provenance.

ALTER TABLE repositories
    ADD COLUMN git_verifier_config JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN git_verification_status TEXT NOT NULL DEFAULT 'unverified' CHECK (
        git_verification_status IN ('unverified', 'verified', 'failed')
    ),
    ADD COLUMN git_verified_at TIMESTAMPTZ,
    ADD COLUMN git_verification_error TEXT;

CREATE TABLE git_verifications (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    repository_id UUID NOT NULL REFERENCES repositories(id),
    ref_name TEXT NOT NULL,
    requested_base_commit_sha TEXT,
    requested_head_commit_sha TEXT NOT NULL,
    base_commit_sha TEXT,
    head_commit_sha TEXT,
    tree_sha TEXT,
    diff_hash TEXT,
    changed_files JSONB NOT NULL DEFAULT '[]'::jsonb,
    commits_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (
        status IN ('pending', 'verified', 'failed', 'legacy_untrusted')
    ),
    error_code TEXT,
    error_message TEXT,
    verifier_version TEXT NOT NULL,
    verified_by_account_id UUID REFERENCES accounts(id),
    verified_by_api_key_id UUID REFERENCES api_keys(id),
    verified_by_agent_id UUID REFERENCES agent_identities(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ,
    CONSTRAINT git_verifications_terminal_shape_check CHECK (
        (status = 'pending' AND completed_at IS NULL)
        OR (status = 'verified' AND completed_at IS NOT NULL
            AND head_commit_sha IS NOT NULL AND tree_sha IS NOT NULL AND diff_hash IS NOT NULL
            AND error_code IS NULL AND error_message IS NULL)
        OR (status = 'failed' AND completed_at IS NOT NULL AND error_code IS NOT NULL)
        OR (status = 'legacy_untrusted' AND completed_at IS NOT NULL)
    ),
    CONSTRAINT git_verifications_diff_hash_check CHECK (
        diff_hash IS NULL OR diff_hash ~ '^sha256:[0-9a-f]{64}$'
    )
);

CREATE INDEX idx_git_verifications_repository_created
    ON git_verifications(repository_id, created_at DESC);
CREATE INDEX idx_git_verifications_status
    ON git_verifications(status, created_at DESC);

ALTER TABLE changesets ADD COLUMN git_verification_id UUID;

-- Preserve historical rows for audit, but explicitly prevent them from satisfying the new Gate.
WITH legacy_commits AS (
    SELECT cs.id AS changeset_id,
           COALESCE(
             jsonb_agg(
               jsonb_build_object(
                 'sha', cr.commit_sha,
                 'message', cr.commit_message,
                 'authorName', cr.author_name,
                 'committedAt', cr.committed_at
               ) ORDER BY cr.created_at
             ) FILTER (WHERE cr.id IS NOT NULL),
             '[]'::jsonb
           ) AS commits,
           (array_agg(cr.commit_sha ORDER BY cr.created_at DESC)
             FILTER (WHERE cr.commit_sha IS NOT NULL))[1] AS head_commit_sha
      FROM changesets cs
      LEFT JOIN commit_records cr ON cr.changeset_id = cs.id
     GROUP BY cs.id
)
INSERT INTO git_verifications (
    repository_id, ref_name, requested_head_commit_sha, head_commit_sha,
    changed_files, commits_json, status, error_code, error_message,
    verifier_version, completed_at, created_at
)
SELECT cs.repository_id,
       COALESCE('refs/heads/' || NULLIF(cs.branch, ''), 'legacy/unknown'),
       'legacy-untrusted:' || cs.id::text,
       legacy.head_commit_sha,
       cs.changed_files,
       legacy.commits,
       'legacy_untrusted',
       'LEGACY_UNTRUSTED',
       'ChangeSet predates server-side Git verification',
       'legacy-migration',
       cs.submitted_at,
       cs.submitted_at
  FROM changesets cs
  JOIN repositories repository ON repository.id = cs.repository_id
  JOIN legacy_commits legacy ON legacy.changeset_id = cs.id;

UPDATE changesets cs
   SET git_verification_id = verification.id
  FROM git_verifications verification
 WHERE verification.status = 'legacy_untrusted'
   AND verification.repository_id = cs.repository_id
   AND verification.requested_head_commit_sha = 'legacy-untrusted:' || cs.id::text
   AND cs.git_verification_id IS NULL;

-- A historical ChangeSet without a repository cannot become trusted. Keep it auditable by
-- attaching it to a deterministic synthetic repository scoped to the same project.
INSERT INTO repositories (project_id, name, git_url, status, git_verifier_config)
SELECT DISTINCT cs.project_id,
       'legacy-untrusted-' || left(cs.project_id::text, 8),
       'legacy://untrusted/' || cs.project_id::text,
       'inactive',
       '{"legacy":true}'::jsonb
  FROM changesets cs
 WHERE cs.repository_id IS NULL
ON CONFLICT DO NOTHING;

UPDATE changesets cs
   SET repository_id = repository.id
  FROM repositories repository
 WHERE cs.repository_id IS NULL
   AND repository.project_id = cs.project_id
   AND repository.name = 'legacy-untrusted-' || left(cs.project_id::text, 8);

INSERT INTO git_verifications (
    repository_id, ref_name, requested_head_commit_sha, changed_files, commits_json,
    status, error_code, error_message, verifier_version, completed_at
)
SELECT cs.repository_id,
       COALESCE('refs/heads/' || NULLIF(cs.branch, ''), 'legacy/unknown'),
       'legacy-untrusted:' || cs.id::text,
       cs.changed_files,
       '[]'::jsonb,
       'legacy_untrusted',
       'LEGACY_UNTRUSTED',
       'ChangeSet predates server-side Git verification',
       'legacy-migration',
       cs.submitted_at
  FROM changesets cs
 WHERE cs.git_verification_id IS NULL;

UPDATE changesets cs
   SET git_verification_id = verification.id
  FROM git_verifications verification
 WHERE cs.git_verification_id IS NULL
   AND verification.status = 'legacy_untrusted'
   AND verification.repository_id = cs.repository_id
   AND verification.requested_head_commit_sha = 'legacy-untrusted:' || cs.id::text;

ALTER TABLE changesets
    ALTER COLUMN repository_id SET NOT NULL,
    ALTER COLUMN git_verification_id SET NOT NULL,
    ADD CONSTRAINT uq_changesets_git_verification UNIQUE(git_verification_id),
    ADD CONSTRAINT fk_changesets_git_verification
        FOREIGN KEY (git_verification_id) REFERENCES git_verifications(id);

UPDATE commit_records record
   SET repository_id = changeset_row.repository_id
  FROM changesets changeset_row
 WHERE changeset_row.id = record.changeset_id
   AND record.repository_id IS NULL;

ALTER TABLE commit_records ADD COLUMN commit_order INT;
WITH ordered AS (
    SELECT id, row_number() OVER (PARTITION BY changeset_id ORDER BY created_at, id)::int AS position
      FROM commit_records
)
UPDATE commit_records record
   SET commit_order = ordered.position
  FROM ordered
 WHERE ordered.id = record.id;
ALTER TABLE commit_records
    ALTER COLUMN repository_id SET NOT NULL,
    ALTER COLUMN commit_order SET NOT NULL,
    ADD CONSTRAINT commit_records_order_positive CHECK (commit_order > 0),
    ADD CONSTRAINT uq_commit_records_changeset_order UNIQUE(changeset_id, commit_order);

CREATE FUNCTION validate_verified_changeset_provenance()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    verification git_verifications%ROWTYPE;
BEGIN
    SELECT * INTO verification FROM git_verifications WHERE id = NEW.git_verification_id;
    IF verification.id IS NULL OR verification.status <> 'verified' THEN
        RAISE EXCEPTION 'changeset requires verified git provenance'
            USING ERRCODE = '23514';
    END IF;
    IF verification.repository_id <> NEW.repository_id THEN
        RAISE EXCEPTION 'changeset repository does not match git verification'
            USING ERRCODE = '23514';
    END IF;
    IF verification.ref_name <> ('refs/heads/' || NEW.branch) THEN
        RAISE EXCEPTION 'changeset branch does not match git verification'
            USING ERRCODE = '23514';
    END IF;
    IF verification.changed_files <> NEW.changed_files THEN
        RAISE EXCEPTION 'changeset changed_files must come from git verification'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER changesets_validate_git_provenance
    BEFORE INSERT ON changesets
    FOR EACH ROW EXECUTE FUNCTION validate_verified_changeset_provenance();

CREATE FUNCTION protect_changeset_git_provenance()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.repository_id IS DISTINCT FROM OLD.repository_id
       OR NEW.git_verification_id IS DISTINCT FROM OLD.git_verification_id
       OR NEW.branch IS DISTINCT FROM OLD.branch
       OR NEW.changed_files IS DISTINCT FROM OLD.changed_files THEN
        RAISE EXCEPTION 'changeset git provenance is immutable'
            USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER changesets_protect_git_provenance
    BEFORE UPDATE OF repository_id, git_verification_id, branch, changed_files ON changesets
    FOR EACH ROW EXECUTE FUNCTION protect_changeset_git_provenance();

CREATE FUNCTION validate_verified_commit_record()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    verification git_verifications%ROWTYPE;
BEGIN
    SELECT verification_row.* INTO verification
      FROM changesets changeset_row
      JOIN git_verifications verification_row ON verification_row.id = changeset_row.git_verification_id
     WHERE changeset_row.id = NEW.changeset_id;
    IF verification.id IS NULL OR verification.status <> 'verified'
       OR verification.repository_id <> NEW.repository_id
       OR NOT verification.commits_json @> jsonb_build_array(jsonb_build_object('sha', NEW.commit_sha)) THEN
        RAISE EXCEPTION 'commit record must come from verified git metadata'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER commit_records_validate_verified
    BEFORE INSERT ON commit_records
    FOR EACH ROW EXECUTE FUNCTION validate_verified_commit_record();

CREATE FUNCTION reject_commit_record_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'commit_records is append-only'
        USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER commit_records_reject_update_delete
    BEFORE UPDATE OR DELETE ON commit_records
    FOR EACH ROW EXECUTE FUNCTION reject_commit_record_mutation();
CREATE TRIGGER commit_records_reject_truncate
    BEFORE TRUNCATE ON commit_records
    FOR EACH STATEMENT EXECUTE FUNCTION reject_commit_record_mutation();

CREATE FUNCTION reject_git_verification_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF OLD.status = 'pending' AND NEW.status IN ('verified', 'failed')
       AND NEW.repository_id = OLD.repository_id
       AND NEW.ref_name = OLD.ref_name
       AND NEW.requested_base_commit_sha IS NOT DISTINCT FROM OLD.requested_base_commit_sha
       AND NEW.requested_head_commit_sha = OLD.requested_head_commit_sha THEN
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'git verification is immutable after completion'
        USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER git_verifications_protect_update_delete
    BEFORE UPDATE OR DELETE ON git_verifications
    FOR EACH ROW EXECUTE FUNCTION reject_git_verification_mutation();
CREATE TRIGGER git_verifications_reject_truncate
    BEFORE TRUNCATE ON git_verifications
    FOR EACH STATEMENT EXECUTE FUNCTION reject_commit_record_mutation();
