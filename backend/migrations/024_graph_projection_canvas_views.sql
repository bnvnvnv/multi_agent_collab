-- Phase 4: make canvas coordinates and materialized graph edges strictly view-scoped.

INSERT INTO canvas_views (project_id, name, view_type, layout_type)
SELECT DISTINCT node.project_id, 'default', 'project', 'layered'
FROM canvas_nodes node
WHERE node.canvas_view_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM canvas_views view
    WHERE view.project_id = node.project_id
      AND view.view_type = 'project'
      AND view.root_entity_type IS NULL
      AND view.root_entity_id IS NULL
  );

UPDATE canvas_nodes node
SET canvas_view_id = (
  SELECT view.id
  FROM canvas_views view
  WHERE view.project_id = node.project_id
  ORDER BY
    (view.view_type = 'project' AND view.root_entity_type IS NULL AND view.root_entity_id IS NULL) DESC,
    (view.name = 'default') DESC,
    view.created_at,
    view.id
  LIMIT 1
)
WHERE node.canvas_view_id IS NULL;

-- Recover legacy edges with no view only when both endpoints already agree on one view.
UPDATE canvas_edges edge
SET canvas_view_id = source.canvas_view_id,
    project_id = source.project_id
FROM canvas_nodes source, canvas_nodes target
WHERE edge.source_node_id = source.id
  AND edge.target_node_id = target.id
  AND edge.canvas_view_id IS NULL
  AND source.canvas_view_id = target.canvas_view_id
  AND source.project_id = target.project_id;

-- Presentation rows that crossed a view/project boundary are not business facts and cannot be repaired safely.
DELETE FROM canvas_edges edge
USING canvas_nodes source, canvas_nodes target
WHERE edge.source_node_id = source.id
  AND edge.target_node_id = target.id
  AND (
    edge.canvas_view_id IS NULL
    OR edge.canvas_view_id <> source.canvas_view_id
    OR edge.canvas_view_id <> target.canvas_view_id
    OR edge.project_id <> source.project_id
    OR edge.project_id <> target.project_id
  );

DELETE FROM canvas_edges edge
USING canvas_nodes node, canvas_views view
WHERE node.canvas_view_id = view.id
  AND node.project_id <> view.project_id
  AND (edge.source_node_id = node.id OR edge.target_node_id = node.id);

DELETE FROM canvas_nodes node
USING canvas_views view
WHERE node.canvas_view_id = view.id
  AND node.project_id <> view.project_id;

ALTER TABLE canvas_nodes ALTER COLUMN canvas_view_id SET NOT NULL;
ALTER TABLE canvas_edges ALTER COLUMN canvas_view_id SET NOT NULL;

DROP INDEX IF EXISTS uq_canvas_nodes_view_entity;
CREATE UNIQUE INDEX uq_canvas_nodes_view_entity
  ON canvas_nodes(canvas_view_id, entity_type, entity_id);

DELETE FROM canvas_edges edge
WHERE edge.id IN (
  SELECT id FROM (
    SELECT id,
      row_number() OVER (
        PARTITION BY canvas_view_id, source_node_id, target_node_id, relation_type
        ORDER BY created_at, id
      ) AS duplicate_number
    FROM canvas_edges
  ) ranked
  WHERE ranked.duplicate_number > 1
);

CREATE UNIQUE INDEX uq_canvas_edges_view_relation
  ON canvas_edges(canvas_view_id, source_node_id, target_node_id, relation_type);

ALTER TABLE canvas_views
  ADD CONSTRAINT uq_canvas_views_id_project UNIQUE(id, project_id);

ALTER TABLE canvas_nodes
  ADD CONSTRAINT uq_canvas_nodes_id_view_project UNIQUE(id, canvas_view_id, project_id),
  ADD CONSTRAINT fk_canvas_nodes_view_project
    FOREIGN KEY (canvas_view_id, project_id) REFERENCES canvas_views(id, project_id);

ALTER TABLE canvas_edges
  ADD CONSTRAINT fk_canvas_edges_view_project
    FOREIGN KEY (canvas_view_id, project_id) REFERENCES canvas_views(id, project_id),
  ADD CONSTRAINT fk_canvas_edges_source_view
    FOREIGN KEY (source_node_id, canvas_view_id, project_id)
    REFERENCES canvas_nodes(id, canvas_view_id, project_id),
  ADD CONSTRAINT fk_canvas_edges_target_view
    FOREIGN KEY (target_node_id, canvas_view_id, project_id)
    REFERENCES canvas_nodes(id, canvas_view_id, project_id);

CREATE INDEX idx_canvas_nodes_view_created ON canvas_nodes(canvas_view_id, created_at, id);
CREATE INDEX idx_canvas_edges_view_created ON canvas_edges(canvas_view_id, created_at, id);
