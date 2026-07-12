-- Phase 5: versioned, persisted canvas projections for bounded hot-path reads.

CREATE TABLE project_graph_revisions (
    project_id UUID PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    revision BIGINT NOT NULL DEFAULT 1 CHECK (revision >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

INSERT INTO project_graph_revisions (project_id, revision)
SELECT id, 1
FROM projects
ON CONFLICT (project_id) DO NOTHING;

ALTER TABLE canvas_views
    ADD COLUMN materialized_revision BIGINT;

ALTER TABLE canvas_nodes
    ADD COLUMN projection_data JSONB NOT NULL DEFAULT '{}'::jsonb,
    ADD COLUMN projection_sort_key TEXT NOT NULL DEFAULT '';

CREATE INDEX idx_canvas_nodes_view_projection_order
    ON canvas_nodes(canvas_view_id, projection_sort_key, id);

CREATE INDEX idx_canvas_edges_view_source_target
    ON canvas_edges(canvas_view_id, source_node_id, target_node_id);

CREATE INDEX idx_canvas_edges_view_target_source
    ON canvas_edges(canvas_view_id, target_node_id, source_node_id);
