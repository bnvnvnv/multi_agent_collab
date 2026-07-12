-- Force existing views to rematerialize with the compact feature workflow projection.
UPDATE project_graph_revisions
   SET revision = revision + 1,
       updated_at = now();

