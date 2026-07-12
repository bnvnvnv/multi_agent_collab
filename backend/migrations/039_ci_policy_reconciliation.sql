-- Version the CI execution policy so disabling and re-enabling CI creates a new immutable
-- Runner Job spec instead of reviving a cancelled job and its stale claim/nonce lifecycle.

ALTER TABLE projects
    ADD COLUMN ci_policy_revision BIGINT NOT NULL DEFAULT 0
    CHECK (ci_policy_revision >= 0);

UPDATE projects
   SET ci_policy_revision = 1
 WHERE ci_required;

COMMENT ON COLUMN projects.ci_policy_revision IS
    'Monotonic revision incremented whenever ci_required changes; embedded in CI Runner Job specs.';
