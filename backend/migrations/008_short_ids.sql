-- 008: 人类可读短编号（UI 设计系统 §9.4）
-- requirements/features/tasks/issues/change_requests 增加项目内自增 seq，
-- 全站以 REQ-12 / FEAT-3 / TASK-47 / ISS-9 / CR-5 呈现与检索。
-- 分配走 BEFORE INSERT 触发器 + project_seq_counters 行锁自增：
-- 插入点分散（评审打回/CI 失败/升级均会建 Issue），触发器保证任何路径都拿到编号。

-- 1) seq 列
ALTER TABLE requirements ADD COLUMN seq INTEGER;
ALTER TABLE features ADD COLUMN seq INTEGER;
ALTER TABLE tasks ADD COLUMN seq INTEGER;
ALTER TABLE issues ADD COLUMN seq INTEGER;
ALTER TABLE change_requests ADD COLUMN seq INTEGER;

-- 2) 项目内计数器（UPSERT 行锁保证并发下不重号）
CREATE TABLE project_seq_counters (
    project_id UUID NOT NULL REFERENCES projects(id),
    entity_type TEXT NOT NULL,
    next_seq INTEGER NOT NULL,
    PRIMARY KEY (project_id, entity_type)
);

CREATE OR REPLACE FUNCTION assign_project_seq() RETURNS trigger AS $$
BEGIN
    IF NEW.seq IS NULL THEN
        INSERT INTO project_seq_counters (project_id, entity_type, next_seq)
        VALUES (NEW.project_id, TG_ARGV[0], 2)
        ON CONFLICT (project_id, entity_type)
        DO UPDATE SET next_seq = project_seq_counters.next_seq + 1
        RETURNING next_seq - 1 INTO NEW.seq;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_requirements_seq BEFORE INSERT ON requirements
    FOR EACH ROW EXECUTE FUNCTION assign_project_seq('requirement');
CREATE TRIGGER trg_features_seq BEFORE INSERT ON features
    FOR EACH ROW EXECUTE FUNCTION assign_project_seq('feature');
CREATE TRIGGER trg_tasks_seq BEFORE INSERT ON tasks
    FOR EACH ROW EXECUTE FUNCTION assign_project_seq('task');
CREATE TRIGGER trg_issues_seq BEFORE INSERT ON issues
    FOR EACH ROW EXECUTE FUNCTION assign_project_seq('issue');
CREATE TRIGGER trg_change_requests_seq BEFORE INSERT ON change_requests
    FOR EACH ROW EXECUTE FUNCTION assign_project_seq('change_request');

-- 3) 存量回填（按创建时间稳定排序；软删除行也占号，保证编号不复用）
UPDATE requirements t SET seq = s.rn FROM (
    SELECT id, row_number() OVER (PARTITION BY project_id ORDER BY created_at, id) AS rn FROM requirements
) s WHERE s.id = t.id;
UPDATE features t SET seq = s.rn FROM (
    SELECT id, row_number() OVER (PARTITION BY project_id ORDER BY created_at, id) AS rn FROM features
) s WHERE s.id = t.id;
UPDATE tasks t SET seq = s.rn FROM (
    SELECT id, row_number() OVER (PARTITION BY project_id ORDER BY created_at, id) AS rn FROM tasks
) s WHERE s.id = t.id;
UPDATE issues t SET seq = s.rn FROM (
    SELECT id, row_number() OVER (PARTITION BY project_id ORDER BY created_at, id) AS rn FROM issues
) s WHERE s.id = t.id;
UPDATE change_requests t SET seq = s.rn FROM (
    SELECT id, row_number() OVER (PARTITION BY project_id ORDER BY created_at, id) AS rn FROM change_requests
) s WHERE s.id = t.id;

-- 4) 计数器落位到已分配的最大值 + 1
INSERT INTO project_seq_counters (project_id, entity_type, next_seq)
SELECT project_id, 'requirement', max(seq) + 1 FROM requirements GROUP BY project_id
UNION ALL SELECT project_id, 'feature', max(seq) + 1 FROM features GROUP BY project_id
UNION ALL SELECT project_id, 'task', max(seq) + 1 FROM tasks GROUP BY project_id
UNION ALL SELECT project_id, 'issue', max(seq) + 1 FROM issues GROUP BY project_id
UNION ALL SELECT project_id, 'change_request', max(seq) + 1 FROM change_requests GROUP BY project_id
ON CONFLICT (project_id, entity_type) DO UPDATE SET next_seq = EXCLUDED.next_seq;

-- 5) 约束与索引
ALTER TABLE requirements ALTER COLUMN seq SET NOT NULL;
ALTER TABLE features ALTER COLUMN seq SET NOT NULL;
ALTER TABLE tasks ALTER COLUMN seq SET NOT NULL;
ALTER TABLE issues ALTER COLUMN seq SET NOT NULL;
ALTER TABLE change_requests ALTER COLUMN seq SET NOT NULL;
CREATE UNIQUE INDEX uq_requirements_project_seq ON requirements(project_id, seq);
CREATE UNIQUE INDEX uq_features_project_seq ON features(project_id, seq);
CREATE UNIQUE INDEX uq_tasks_project_seq ON tasks(project_id, seq);
CREATE UNIQUE INDEX uq_issues_project_seq ON issues(project_id, seq);
CREATE UNIQUE INDEX uq_change_requests_project_seq ON change_requests(project_id, seq);

-- 反查"挂在某任务上的 Issue"是抽屉证据链的热路径（GET /tasks/{id}/issues，§9.2）
CREATE INDEX idx_issue_links_target ON issue_links(target_type, target_id);
