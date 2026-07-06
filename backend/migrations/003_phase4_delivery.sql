-- Phase 4 交付链路：ChangeSet 超范围检查（08_CONFLICT_DETECTION §10）产生的越界记录
-- 复用 conflicts 表落库，新增 out_of_scope 冲突类型（不阻断提交，仅告警）。

ALTER TABLE conflicts DROP CONSTRAINT conflicts_conflict_type_check;
ALTER TABLE conflicts ADD CONSTRAINT conflicts_conflict_type_check CHECK (conflict_type IN (
    'same_api_modify', 'same_table_modify', 'same_class_modify', 'same_page_modify',
    'contract_changed', 'dependency_not_done', 'migration_conflict', 'broad_path_overlap',
    'out_of_scope'
));
