-- Canvas materialization depends on both business graph facts and projection code semantics.
-- Persist the code-level projection version so a deployment can invalidate stale cached views
-- without fabricating a business graph change or requiring a one-off data rewrite.

ALTER TABLE canvas_views
    ADD COLUMN projection_version BIGINT NOT NULL DEFAULT 0
    CHECK (projection_version >= 0);

COMMENT ON COLUMN canvas_views.projection_version IS
    'Code-level canvas projection version used with materialized_revision for cache invalidation.';
