-- 026: project-scoped global search. pg_trgm supports indexed infix and fuzzy
-- matching for both English and multibyte text.

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE INDEX idx_requirements_search_title_trgm
    ON requirements USING gin (lower(title) gin_trgm_ops)
    WHERE deleted_at IS NULL;
CREATE INDEX idx_requirements_search_summary_trgm
    ON requirements USING gin (lower(COALESCE(summary, '')) gin_trgm_ops)
    WHERE deleted_at IS NULL;

CREATE INDEX idx_features_search_title_trgm
    ON features USING gin (lower(title) gin_trgm_ops)
    WHERE deleted_at IS NULL;
CREATE INDEX idx_features_search_summary_trgm
    ON features USING gin (lower(COALESCE(summary, '')) gin_trgm_ops)
    WHERE deleted_at IS NULL;

CREATE INDEX idx_tasks_search_title_trgm
    ON tasks USING gin (lower(title) gin_trgm_ops)
    WHERE deleted_at IS NULL;
CREATE INDEX idx_tasks_search_summary_trgm
    ON tasks USING gin (lower(COALESCE(summary, '')) gin_trgm_ops)
    WHERE deleted_at IS NULL;

CREATE INDEX idx_issues_search_title_trgm
    ON issues USING gin (lower(title) gin_trgm_ops);
CREATE INDEX idx_issues_search_description_trgm
    ON issues USING gin (lower(COALESCE(description, '')) gin_trgm_ops);

CREATE INDEX idx_change_requests_search_title_trgm
    ON change_requests USING gin (lower(title) gin_trgm_ops);
CREATE INDEX idx_change_requests_search_description_trgm
    ON change_requests USING gin (lower(COALESCE(description, '')) gin_trgm_ops);
