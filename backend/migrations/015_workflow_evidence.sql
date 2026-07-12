-- Phase 2: immutable revisions, explicit review rounds, and frozen contract baselines.

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ---------------------------------------------------------------------------
-- Immutable document revisions
-- ---------------------------------------------------------------------------

ALTER TABLE design_versions
    ADD COLUMN title_snapshot TEXT,
    ADD COLUMN summary_snapshot TEXT;
UPDATE design_versions revision
   SET title_snapshot = target.title,
       summary_snapshot = target.summary
  FROM design_docs target
 WHERE target.id = revision.design_doc_id;
ALTER TABLE design_versions ALTER COLUMN title_snapshot SET NOT NULL;

ALTER TABLE contract_versions
    ADD COLUMN name_snapshot TEXT,
    ADD COLUMN contract_type_snapshot TEXT,
    ADD COLUMN design_doc_id_snapshot UUID;
UPDATE contract_versions revision
   SET name_snapshot = target.name,
       contract_type_snapshot = target.contract_type,
       design_doc_id_snapshot = target.design_doc_id
  FROM contracts target
 WHERE target.id = revision.contract_id;
ALTER TABLE contract_versions
    ALTER COLUMN name_snapshot SET NOT NULL,
    ALTER COLUMN contract_type_snapshot SET NOT NULL,
    ADD CONSTRAINT contract_versions_contract_type_snapshot_check CHECK (
        contract_type_snapshot IN ('api', 'data', 'page', 'job', 'integration')
    );

ALTER TABLE requirement_versions ADD COLUMN content_hash TEXT;
ALTER TABLE feature_versions     ADD COLUMN content_hash TEXT;
ALTER TABLE design_versions      ADD COLUMN content_hash TEXT;
ALTER TABLE contract_versions    ADD COLUMN content_hash TEXT;
ALTER TABLE task_versions        ADD COLUMN content_hash TEXT;

CREATE FUNCTION workflow_revision_content_hash(row_data JSONB)
RETURNS TEXT
LANGUAGE SQL
IMMUTABLE
STRICT
AS $$
    SELECT 'sha256:' || encode(
        digest(
            (row_data - ARRAY[
                'id',
                'content_hash',
                'created_by_account_id',
                'created_by_api_key_id',
                'created_by_agent_id',
                'created_at'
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
    -- Caller-provided hashes are never trusted: the database hashes the canonical JSONB row.
    NEW.content_hash := workflow_revision_content_hash(to_jsonb(NEW));
    RETURN NEW;
END;
$$;

UPDATE requirement_versions
   SET content_hash = workflow_revision_content_hash(to_jsonb(requirement_versions));
UPDATE feature_versions
   SET content_hash = workflow_revision_content_hash(to_jsonb(feature_versions));
UPDATE design_versions
   SET content_hash = workflow_revision_content_hash(to_jsonb(design_versions));
UPDATE contract_versions
   SET content_hash = workflow_revision_content_hash(to_jsonb(contract_versions));
UPDATE task_versions
   SET content_hash = workflow_revision_content_hash(to_jsonb(task_versions));

ALTER TABLE requirement_versions
    ALTER COLUMN content_hash SET NOT NULL,
    ADD CONSTRAINT requirement_versions_content_hash_check
        CHECK (content_hash ~ '^sha256:[0-9a-f]{64}$');
ALTER TABLE feature_versions
    ALTER COLUMN content_hash SET NOT NULL,
    ADD CONSTRAINT feature_versions_content_hash_check
        CHECK (content_hash ~ '^sha256:[0-9a-f]{64}$');
ALTER TABLE design_versions
    ALTER COLUMN content_hash SET NOT NULL,
    ADD CONSTRAINT design_versions_content_hash_check
        CHECK (content_hash ~ '^sha256:[0-9a-f]{64}$');
ALTER TABLE contract_versions
    ALTER COLUMN content_hash SET NOT NULL,
    ADD CONSTRAINT contract_versions_content_hash_check
        CHECK (content_hash ~ '^sha256:[0-9a-f]{64}$');
ALTER TABLE task_versions
    ALTER COLUMN content_hash SET NOT NULL,
    ADD CONSTRAINT task_versions_content_hash_check
        CHECK (content_hash ~ '^sha256:[0-9a-f]{64}$');

CREATE TRIGGER requirement_versions_set_content_hash
    BEFORE INSERT ON requirement_versions
    FOR EACH ROW EXECUTE FUNCTION set_workflow_revision_content_hash();
CREATE TRIGGER feature_versions_set_content_hash
    BEFORE INSERT ON feature_versions
    FOR EACH ROW EXECUTE FUNCTION set_workflow_revision_content_hash();
CREATE TRIGGER design_versions_set_content_hash
    BEFORE INSERT ON design_versions
    FOR EACH ROW EXECUTE FUNCTION set_workflow_revision_content_hash();
CREATE TRIGGER contract_versions_set_content_hash
    BEFORE INSERT ON contract_versions
    FOR EACH ROW EXECUTE FUNCTION set_workflow_revision_content_hash();
CREATE TRIGGER task_versions_set_content_hash
    BEFORE INSERT ON task_versions
    FOR EACH ROW EXECUTE FUNCTION set_workflow_revision_content_hash();

CREATE FUNCTION reject_workflow_revision_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION '% is append-only', TG_TABLE_NAME
        USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER requirement_versions_reject_mutation
    BEFORE UPDATE OR DELETE OR TRUNCATE ON requirement_versions
    FOR EACH STATEMENT EXECUTE FUNCTION reject_workflow_revision_mutation();
CREATE TRIGGER feature_versions_reject_mutation
    BEFORE UPDATE OR DELETE OR TRUNCATE ON feature_versions
    FOR EACH STATEMENT EXECUTE FUNCTION reject_workflow_revision_mutation();
CREATE TRIGGER design_versions_reject_mutation
    BEFORE UPDATE OR DELETE OR TRUNCATE ON design_versions
    FOR EACH STATEMENT EXECUTE FUNCTION reject_workflow_revision_mutation();
CREATE TRIGGER contract_versions_reject_mutation
    BEFORE UPDATE OR DELETE OR TRUNCATE ON contract_versions
    FOR EACH STATEMENT EXECUTE FUNCTION reject_workflow_revision_mutation();
CREATE TRIGGER task_versions_reject_mutation
    BEFORE UPDATE OR DELETE OR TRUNCATE ON task_versions
    FOR EACH STATEMENT EXECUTE FUNCTION reject_workflow_revision_mutation();

-- ---------------------------------------------------------------------------
-- Review rounds bind every decision to one immutable revision.
-- ---------------------------------------------------------------------------

CREATE TABLE review_rounds (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    project_id UUID NOT NULL REFERENCES projects(id),
    target_type TEXT NOT NULL CHECK (target_type IN (
        'requirement', 'design_doc', 'contract', 'task', 'changeset'
    )),
    target_id UUID NOT NULL,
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
    CONSTRAINT review_rounds_closed_state_check CHECK (
        (status = 'open' AND closed_at IS NULL)
        OR (status <> 'open' AND closed_at IS NOT NULL)
    ),
    UNIQUE(target_type, target_id, round_number)
);

CREATE UNIQUE INDEX uq_review_rounds_open_target
    ON review_rounds(target_type, target_id)
    WHERE status = 'open';
CREATE INDEX idx_review_rounds_project_submitted
    ON review_rounds(project_id, submitted_at DESC);
CREATE INDEX idx_review_rounds_revision
    ON review_rounds(target_type, target_id, revision_number);

CREATE FUNCTION validate_review_round_revision()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    revision_matches BOOLEAN := false;
BEGIN
    CASE NEW.target_type
        WHEN 'requirement' THEN
            SELECT true INTO revision_matches
              FROM requirement_versions revision
              JOIN requirements target ON target.id = revision.requirement_id
             WHERE revision.id = NEW.revision_id
               AND revision.requirement_id = NEW.target_id
               AND revision.version = NEW.revision_number
               AND target.project_id = NEW.project_id;
        WHEN 'design_doc' THEN
            SELECT true INTO revision_matches
              FROM design_versions revision
              JOIN design_docs target ON target.id = revision.design_doc_id
             WHERE revision.id = NEW.revision_id
               AND revision.design_doc_id = NEW.target_id
               AND revision.version = NEW.revision_number
               AND target.project_id = NEW.project_id;
        WHEN 'contract' THEN
            SELECT true INTO revision_matches
              FROM contract_versions revision
              JOIN contracts target ON target.id = revision.contract_id
             WHERE revision.id = NEW.revision_id
               AND revision.contract_id = NEW.target_id
               AND revision.version = NEW.revision_number
               AND target.project_id = NEW.project_id;
        WHEN 'task' THEN
            SELECT true INTO revision_matches
              FROM task_versions revision
              JOIN tasks target ON target.id = revision.task_id
             WHERE revision.id = NEW.revision_id
               AND revision.task_id = NEW.target_id
               AND revision.version = NEW.revision_number
               AND target.project_id = NEW.project_id;
        WHEN 'changeset' THEN
            SELECT true INTO revision_matches
              FROM changesets target
             WHERE target.id = NEW.target_id
               AND NEW.revision_id = target.id
               AND NEW.revision_number = 1
               AND target.project_id = NEW.project_id;
    END CASE;

    IF revision_matches IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'review round revision does not match target/project'
            USING ERRCODE = '23503';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER review_rounds_validate_revision
    BEFORE INSERT OR UPDATE OF project_id, target_type, target_id, revision_id, revision_number
    ON review_rounds
    FOR EACH ROW EXECUTE FUNCTION validate_review_round_revision();

CREATE FUNCTION protect_review_round_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'review_rounds is append-only'
            USING ERRCODE = '55000';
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
       AND NEW.status = 'superseded'
       AND NEW.closed_at IS NOT NULL THEN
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

ALTER TABLE reviews ADD COLUMN review_round_id UUID REFERENCES review_rounds(id);

-- Historical reviews have no explicit round marker. Grouping by target revision preserves every
-- review row, gives deterministic round numbers, and marks comment-only legacy rounds superseded
-- rather than incorrectly reopening stale work.
WITH normalized AS (
    SELECT r.*,
           CASE r.target_type
               WHEN 'requirement' THEN requirement_revision.id
               WHEN 'design_doc' THEN design_revision.id
               WHEN 'contract' THEN contract_revision.id
               WHEN 'task' THEN task_revision.id
               WHEN 'changeset' THEN changeset.id
           END AS revision_id,
           CASE WHEN r.target_type = 'changeset' THEN 1 ELSE r.target_version END AS revision_number,
           CASE r.target_type
               WHEN 'requirement' THEN requirement_revision.created_by_account_id
               WHEN 'design_doc' THEN design_revision.created_by_account_id
               WHEN 'contract' THEN contract_revision.created_by_account_id
               WHEN 'task' THEN task_revision.created_by_account_id
               WHEN 'changeset' THEN changeset.submitted_by_account_id
           END AS submitter_account_id,
           CASE r.target_type
               WHEN 'requirement' THEN requirement_revision.created_by_api_key_id
               WHEN 'design_doc' THEN design_revision.created_by_api_key_id
               WHEN 'contract' THEN contract_revision.created_by_api_key_id
               WHEN 'task' THEN task_revision.created_by_api_key_id
               WHEN 'changeset' THEN changeset.submitted_by_api_key_id
           END AS submitter_api_key_id,
           CASE r.target_type
               WHEN 'requirement' THEN requirement_revision.created_by_agent_id
               WHEN 'design_doc' THEN design_revision.created_by_agent_id
               WHEN 'contract' THEN contract_revision.created_by_agent_id
               WHEN 'task' THEN task_revision.created_by_agent_id
               WHEN 'changeset' THEN changeset.submitted_by_agent_id
           END AS submitter_agent_id
      FROM reviews r
      LEFT JOIN requirement_versions requirement_revision
        ON r.target_type = 'requirement'
       AND requirement_revision.requirement_id = r.target_id
       AND requirement_revision.version = r.target_version
      LEFT JOIN design_versions design_revision
        ON r.target_type = 'design_doc'
       AND design_revision.design_doc_id = r.target_id
       AND design_revision.version = r.target_version
      LEFT JOIN contract_versions contract_revision
        ON r.target_type = 'contract'
       AND contract_revision.contract_id = r.target_id
       AND contract_revision.version = r.target_version
      LEFT JOIN task_versions task_revision
        ON r.target_type = 'task'
       AND task_revision.task_id = r.target_id
       AND task_revision.version = r.target_version
      LEFT JOIN changesets changeset
        ON r.target_type = 'changeset' AND changeset.id = r.target_id
), grouped AS (
    SELECT project_id, target_type, target_id, revision_id, revision_number,
           min(created_at) AS submitted_at,
           max(created_at) AS closed_at,
           (array_agg(submitter_account_id ORDER BY created_at))[1] AS submitter_account_id,
           (array_agg(submitter_api_key_id ORDER BY created_at))[1] AS submitter_api_key_id,
           (array_agg(submitter_agent_id ORDER BY created_at))[1] AS submitter_agent_id,
           CASE
               WHEN bool_or(status = 'rejected') THEN 'rejected'
               WHEN bool_or(status = 'changes_requested') THEN 'changes_requested'
               WHEN bool_or(status = 'approved') THEN 'approved'
               ELSE 'superseded'
           END AS round_status
      FROM normalized
     WHERE revision_id IS NOT NULL AND revision_number IS NOT NULL
     GROUP BY project_id, target_type, target_id, revision_id, revision_number
), numbered AS (
    SELECT grouped.*,
           row_number() OVER (
               PARTITION BY target_type, target_id
               ORDER BY revision_number, submitted_at, revision_id
           ) AS round_number
      FROM grouped
)
INSERT INTO review_rounds (
    project_id, target_type, target_id, revision_id, revision_number, round_number, status,
    submitted_by_account_id, submitted_by_api_key_id, submitted_by_agent_id, submitted_at, closed_at
)
SELECT project_id, target_type, target_id, revision_id, revision_number, round_number, round_status,
       submitter_account_id, submitter_api_key_id, submitter_agent_id, submitted_at, closed_at
  FROM numbered;

UPDATE reviews review
   SET review_round_id = round.id
  FROM review_rounds round
 WHERE review.review_round_id IS NULL
   AND round.target_type = review.target_type
   AND round.target_id = review.target_id
   AND round.revision_number = CASE
       WHEN review.target_type = 'changeset' THEN 1 ELSE review.target_version
   END;

CREATE INDEX idx_reviews_review_round ON reviews(review_round_id);

-- ---------------------------------------------------------------------------
-- Contract baselines replace unverified integer version links.
-- ---------------------------------------------------------------------------

ALTER TABLE contract_versions
    ADD CONSTRAINT uq_contract_versions_contract_id_id UNIQUE(contract_id, id);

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
    ON contract_baselines(contract_id)
    WHERE status = 'active';
CREATE INDEX idx_contract_baselines_version ON contract_baselines(contract_version_id);

CREATE FUNCTION validate_contract_baseline_hash()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
    revision_hash TEXT;
BEGIN
    SELECT content_hash INTO revision_hash
      FROM contract_versions
     WHERE id = NEW.contract_version_id AND contract_id = NEW.contract_id;
    IF revision_hash IS NULL THEN
        RAISE EXCEPTION 'contract baseline version does not belong to contract'
            USING ERRCODE = '23503';
    END IF;
    IF NEW.content_hash IS NULL THEN
        NEW.content_hash := revision_hash;
    ELSIF NEW.content_hash <> revision_hash THEN
        RAISE EXCEPTION 'contract baseline content hash does not match revision'
            USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER contract_baselines_validate_hash
    BEFORE INSERT ON contract_baselines
    FOR EACH ROW EXECUTE FUNCTION validate_contract_baseline_hash();

-- Every legacy integer link must resolve to an actual immutable contract revision before the old
-- column is removed. Abort instead of manufacturing a snapshot from mutable current state.
DO $$
DECLARE
    unresolved_count BIGINT;
BEGIN
    SELECT count(*) INTO unresolved_count
      FROM task_contract_links link
      LEFT JOIN contract_versions revision
        ON revision.contract_id = link.contract_id
       AND revision.version = link.contract_version
     WHERE revision.id IS NULL;
    IF unresolved_count > 0 THEN
        RAISE EXCEPTION 'cannot migrate % task contract links: contract revision is missing', unresolved_count;
    END IF;
END;
$$;

WITH needed_revisions AS (
    SELECT revision.id, revision.contract_id, revision.version, revision.content_hash,
           revision.created_by_account_id, revision.created_by_api_key_id,
           revision.created_by_agent_id, revision.created_at, revision.status
      FROM contract_versions revision
     WHERE revision.status = 'frozen'
    UNION
    SELECT revision.id, revision.contract_id, revision.version, revision.content_hash,
           revision.created_by_account_id, revision.created_by_api_key_id,
           revision.created_by_agent_id, revision.created_at, revision.status
      FROM task_contract_links link
      JOIN contract_versions revision
        ON revision.contract_id = link.contract_id
       AND revision.version = link.contract_version
), ranked AS (
    SELECT needed_revisions.*,
           row_number() OVER (
               PARTITION BY contract_id ORDER BY version, created_at, id
           ) AS baseline_number,
           max(version) FILTER (WHERE status = 'frozen') OVER (
               PARTITION BY contract_id
           ) AS latest_frozen_version
      FROM needed_revisions
)
INSERT INTO contract_baselines (
    contract_id, contract_version_id, baseline_number, content_hash, status,
    frozen_by_account_id, frozen_by_api_key_id, frozen_by_agent_id, frozen_at, created_at
)
SELECT contract_id, id, baseline_number, content_hash,
       CASE WHEN status = 'frozen' AND version = latest_frozen_version THEN 'active' ELSE 'superseded' END,
       created_by_account_id, created_by_api_key_id, created_by_agent_id, created_at, created_at
  FROM ranked;

ALTER TABLE contracts ADD COLUMN active_baseline_id UUID;

UPDATE contracts contract
   SET active_baseline_id = baseline.id
  FROM contract_baselines baseline
 WHERE baseline.contract_id = contract.id AND baseline.status = 'active';

ALTER TABLE contracts
    ADD CONSTRAINT fk_contracts_active_baseline
        FOREIGN KEY (id, active_baseline_id)
        REFERENCES contract_baselines(contract_id, id)
        DEFERRABLE INITIALLY DEFERRED;

ALTER TABLE task_contract_links ADD COLUMN baseline_id UUID;

UPDATE task_contract_links link
   SET baseline_id = baseline.id
  FROM contract_versions revision
  JOIN contract_baselines baseline
    ON baseline.contract_id = revision.contract_id
   AND baseline.contract_version_id = revision.id
 WHERE revision.contract_id = link.contract_id
   AND revision.version = link.contract_version;

ALTER TABLE task_contract_links
    ALTER COLUMN baseline_id SET NOT NULL,
    ADD CONSTRAINT fk_task_contract_links_baseline
        FOREIGN KEY (contract_id, baseline_id)
        REFERENCES contract_baselines(contract_id, id);

ALTER TABLE task_contract_links DROP CONSTRAINT task_contract_links_pkey;
ALTER TABLE task_contract_links DROP COLUMN contract_version;
ALTER TABLE task_contract_links
    ADD PRIMARY KEY (task_id, contract_id, baseline_id);
CREATE INDEX idx_task_contract_links_baseline ON task_contract_links(baseline_id);

CREATE FUNCTION protect_contract_baseline_mutation()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'contract_baselines is append-only'
            USING ERRCODE = '55000';
    END IF;

    IF OLD.status = 'active'
       AND NEW.status = 'superseded'
       AND (to_jsonb(NEW) - 'status') = (to_jsonb(OLD) - 'status') THEN
        RETURN NEW;
    END IF;

    RAISE EXCEPTION 'contract baseline is immutable; only active to superseded is allowed'
        USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER contract_baselines_protect_mutation
    BEFORE UPDATE OR DELETE ON contract_baselines
    FOR EACH ROW EXECUTE FUNCTION protect_contract_baseline_mutation();
CREATE TRIGGER contract_baselines_reject_truncate
    BEFORE TRUNCATE ON contract_baselines
    FOR EACH STATEMENT EXECUTE FUNCTION reject_workflow_revision_mutation();

CREATE FUNCTION protect_task_contract_baseline_binding()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.contract_id IS DISTINCT FROM OLD.contract_id
       OR NEW.baseline_id IS DISTINCT FROM OLD.baseline_id THEN
        RAISE EXCEPTION 'task contract baseline binding is immutable'
            USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER task_contract_links_protect_baseline
    BEFORE UPDATE OF contract_id, baseline_id ON task_contract_links
    FOR EACH ROW EXECUTE FUNCTION protect_task_contract_baseline_binding();
