-- Keep user-arranged coordinates stable while allowing untouched workflow nodes to follow
-- topology changes such as adding a new Feature branch.

ALTER TABLE canvas_nodes
    ADD COLUMN position_locked BOOLEAN NOT NULL DEFAULT false;

-- Existing materialization refreshes never touched updated_at. A later timestamp therefore
-- records an explicit PATCH or saved layout and can be preserved across the v2 topology upgrade.
UPDATE canvas_nodes
   SET position_locked = true
 WHERE updated_at > created_at;

COMMENT ON COLUMN canvas_nodes.position_locked IS
    'True after an explicit node move or saved layout; automatic projection refreshes preserve locked coordinates.';
