#!/usr/bin/env bash
set -Eeuo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
workspace="$(mktemp -d)"
DATABASE_URL="${DATABASE_URL:-}"
POSTGRES_CONTAINER="${POSTGRES_CONTAINER:-}"
POSTGRES_SERVICE="${POSTGRES_SERVICE:-postgres}"
DB_USER="${DB_USER:-collab}"
MAINTENANCE_DB="${MAINTENANCE_DB:-postgres}"
TEST_COMMAND_TIMEOUT_SECONDS="${TEST_COMMAND_TIMEOUT_SECONDS:-300}"
fixture_database="${BACKUP_TEST_DB_NAME:-${DB_NAME:-collab_test}}"
test_database="collab_backup_test_$(date -u +%Y%m%d%H%M%S)_$$_${RANDOM}"
test_database_created='false'

[[ "$TEST_COMMAND_TIMEOUT_SECONDS" =~ ^[1-9][0-9]*$ ]] || {
  printf 'TEST_COMMAND_TIMEOUT_SECONDS 必须是正整数\n' >&2
  exit 1
}
[[ "$fixture_database" =~ ^[A-Za-z_][A-Za-z0-9_]{0,62}$ ]] || {
  printf 'BACKUP_TEST_DB_NAME 不合法: %s\n' "$fixture_database" >&2
  exit 1
}
command -v timeout >/dev/null 2>&1 || {
  printf '缺少命令: timeout\n' >&2
  exit 1
}

run_timed() {
  timeout --foreground "${TEST_COMMAND_TIMEOUT_SECONDS}s" "$@"
}

connection_url_for_db() {
  local database="$1"
  local raw="$DATABASE_URL"
  local query=''
  [[ "$raw" =~ ^postgres(ql)?://.+/[^/?]+(\?.*)?$ ]] || {
    printf 'DATABASE_URL 必须显式包含数据库路径\n' >&2
    return 1
  }
  if [[ "$raw" == *'?'* ]]; then
    query="?${raw#*\?}"
    raw="${raw%%\?*}"
  fi
  printf '%s/%s%s' "${raw%/*}" "$database" "$query"
}

if [[ -n "$DATABASE_URL" ]]; then
  command -v pg_dump >/dev/null 2>&1 || { printf '缺少命令: pg_dump\n' >&2; exit 1; }
  command -v pg_restore >/dev/null 2>&1 || { printf '缺少命令: pg_restore\n' >&2; exit 1; }
  command -v createdb >/dev/null 2>&1 || { printf '缺少命令: createdb\n' >&2; exit 1; }
  command -v dropdb >/dev/null 2>&1 || { printf '缺少命令: dropdb\n' >&2; exit 1; }
  DB_MODE='direct'
elif [[ -n "$POSTGRES_CONTAINER" ]]; then
  command -v docker >/dev/null 2>&1 || { printf '缺少命令: docker\n' >&2; exit 1; }
  run_timed docker inspect "$POSTGRES_CONTAINER" >/dev/null 2>&1 || {
    printf 'PostgreSQL 容器不存在: %s\n' "$POSTGRES_CONTAINER" >&2
    exit 1
  }
  DB_MODE='container'
else
  command -v docker >/dev/null 2>&1 || { printf '缺少命令: docker\n' >&2; exit 1; }
  run_timed docker compose version >/dev/null 2>&1 || { printf 'docker compose 不可用\n' >&2; exit 1; }
  DB_MODE='compose'
fi

psql_input() {
  case "$DB_MODE" in
    direct)
      run_timed psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -q
      ;;
    container)
      run_timed docker exec -i "$POSTGRES_CONTAINER" \
        psql -U "$DB_USER" -d "$test_database" -X -v ON_ERROR_STOP=1 -q
      ;;
    compose)
      run_timed docker compose exec -T "$POSTGRES_SERVICE" \
        psql -U "$DB_USER" -d "$test_database" -X -v ON_ERROR_STOP=1 -q
      ;;
  esac
}

drop_test_database() {
  [[ "$test_database_created" == 'true' ]] || return 0
  case "$DB_MODE" in
    direct)
      run_timed dropdb --maintenance-db="$(connection_url_for_db "$MAINTENANCE_DB")" \
        --if-exists --force "$test_database" || return 1
      ;;
    container)
      run_timed docker exec "$POSTGRES_CONTAINER" \
        dropdb -U "$DB_USER" --maintenance-db="$MAINTENANCE_DB" --if-exists --force "$test_database" || \
        return 1
      ;;
    compose)
      run_timed docker compose exec -T "$POSTGRES_SERVICE" \
        dropdb -U "$DB_USER" --maintenance-db="$MAINTENANCE_DB" --if-exists --force "$test_database" || \
        return 1
      ;;
  esac
  test_database_created='false'
}

cleanup() {
  local status=$?
  trap - EXIT
  if ! drop_test_database >/dev/null 2>&1; then
    printf '无法清理隔离备份测试数据库: %s\n' "$test_database" >&2
    status=1
  fi
  rm -rf "$workspace"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

seed_archive="${workspace}/fixture.dump"
case "$DB_MODE" in
  direct)
    run_timed pg_dump --dbname="$(connection_url_for_db "$fixture_database")" \
      --format=custom --no-owner --no-privileges > "$seed_archive"
    run_timed createdb --maintenance-db="$(connection_url_for_db "$MAINTENANCE_DB")" \
      --template=template0 "$test_database"
    test_database_created='true'
    run_timed pg_restore --dbname="$(connection_url_for_db "$test_database")" \
      --exit-on-error --no-owner --no-privileges "$seed_archive"
    DATABASE_URL="$(connection_url_for_db "$test_database")"
    export DATABASE_URL
    ;;
  container)
    run_timed docker exec "$POSTGRES_CONTAINER" \
      pg_dump -U "$DB_USER" -d "$fixture_database" --format=custom --no-owner --no-privileges \
      > "$seed_archive"
    run_timed docker exec "$POSTGRES_CONTAINER" \
      createdb -U "$DB_USER" --maintenance-db="$MAINTENANCE_DB" --template=template0 "$test_database"
    test_database_created='true'
    run_timed docker exec -i "$POSTGRES_CONTAINER" \
      pg_restore -U "$DB_USER" -d "$test_database" --exit-on-error --no-owner --no-privileges \
      < "$seed_archive"
    ;;
  compose)
    run_timed docker compose exec -T "$POSTGRES_SERVICE" \
      pg_dump -U "$DB_USER" -d "$fixture_database" --format=custom --no-owner --no-privileges \
      > "$seed_archive"
    run_timed docker compose exec -T "$POSTGRES_SERVICE" \
      createdb -U "$DB_USER" --maintenance-db="$MAINTENANCE_DB" --template=template0 "$test_database"
    test_database_created='true'
    run_timed docker compose exec -T "$POSTGRES_SERVICE" \
      pg_restore -U "$DB_USER" -d "$test_database" --exit-on-error --no-owner --no-privileges \
      < "$seed_archive"
    ;;
esac
printf 'BACKUP_TEST_SOURCE_DATABASE=%s\n' "$test_database"

# Ensure the drill validates non-empty version chains and cross-project graph links,
# rather than passing vacuously against the minimal seed database.
psql_input <<'SQL'
DO $$
DECLARE
  v_project_id uuid;
  v_account_id uuid;
  v_api_key_id uuid;
  v_requirement_id uuid;
  v_requirement_version_id uuid;
  v_analysis_round_id uuid;
  v_design_stage_revision_id uuid;
  v_feature_id uuid;
  v_design_id uuid;
  v_contract_id uuid;
  v_task_id uuid;
  v_test_case_id uuid;
  v_canvas_view_id uuid;
  v_requirement_node_id uuid;
  v_feature_node_id uuid;
BEGIN
  SELECT id INTO v_project_id FROM projects ORDER BY created_at LIMIT 1;
  SELECT id INTO v_account_id FROM accounts ORDER BY created_at LIMIT 1;
  SELECT id INTO v_api_key_id FROM api_keys WHERE account_id = v_account_id ORDER BY created_at LIMIT 1;
  IF v_project_id IS NULL OR v_account_id IS NULL OR v_api_key_id IS NULL THEN
    RAISE EXCEPTION 'backup fixture requires one seeded project, account and API key';
  END IF;

  INSERT INTO requirements (
    project_id, title, markdown, structured_json, created_by_account_id, created_by_api_key_id
  ) VALUES (
    v_project_id, 'Backup drill requirement', '# Backup drill', '{"acceptance":true}', v_account_id, v_api_key_id
  ) RETURNING id INTO v_requirement_id;
  INSERT INTO requirement_versions (
    requirement_id, version, title, markdown_snapshot, structured_json_snapshot,
    created_by_account_id, created_by_api_key_id
  ) VALUES (
    v_requirement_id, 1, 'Backup drill requirement', '# Backup drill', '{"acceptance":true}',
    v_account_id, v_api_key_id
  ) RETURNING id INTO v_requirement_version_id;

  INSERT INTO review_rounds (
    project_id, target_type, target_id, target_stage, revision_id, revision_number, round_number,
    status, submitted_by_account_id, submitted_by_api_key_id, closed_at
  ) VALUES (
    v_project_id, 'requirement', v_requirement_id, NULL, v_requirement_version_id, 1, 1,
    'approved', v_account_id, v_api_key_id, now()
  ) RETURNING id INTO v_analysis_round_id;

  INSERT INTO workflow_stage_revisions (
    project_id, scope_type, scope_id, stage, revision_number, snapshot_json, evidence_hash,
    contributor_principals_json, created_by_account_id, created_by_api_key_id
  ) VALUES (
    v_project_id, 'requirement', v_requirement_id, 'design', 1, '{"backup":true}',
    'sha256:' || repeat('a', 64), '[]', v_account_id, v_api_key_id
  ) RETURNING id INTO v_design_stage_revision_id;
  INSERT INTO workflow_stage_revision_bases (revision_id, basis_review_round_id, ordinal)
  VALUES (v_design_stage_revision_id, v_analysis_round_id, 1);
  INSERT INTO review_rounds (
    project_id, target_type, target_id, target_stage, revision_id, revision_number, round_number,
    status, submitted_by_account_id, submitted_by_api_key_id, closed_at
  ) VALUES (
    v_project_id, 'requirement', v_requirement_id, 'design', v_design_stage_revision_id, 1, 1,
    'approved', v_account_id, v_api_key_id, now()
  );

  INSERT INTO features (
    project_id, title, markdown, structured_json, created_by_account_id, created_by_api_key_id
  ) VALUES (
    v_project_id, 'Backup drill feature', 'Feature body', '{}', v_account_id, v_api_key_id
  ) RETURNING id INTO v_feature_id;
  INSERT INTO feature_versions (
    feature_id, version, title, markdown_snapshot, structured_json_snapshot,
    created_by_account_id, created_by_api_key_id
  ) VALUES (
    v_feature_id, 1, 'Backup drill feature', 'Feature body', '{}', v_account_id, v_api_key_id
  );
  INSERT INTO requirement_features (requirement_id, feature_id)
  VALUES (v_requirement_id, v_feature_id);

  INSERT INTO design_docs (
    project_id, title, markdown, structured_json, created_by_account_id, created_by_api_key_id
  ) VALUES (
    v_project_id, 'Backup drill design', 'Design body', '{}', v_account_id, v_api_key_id
  ) RETURNING id INTO v_design_id;
  INSERT INTO design_versions (
    design_doc_id, version, title_snapshot, markdown_snapshot, structured_json_snapshot,
    source_versions, created_by_account_id, created_by_api_key_id
  ) VALUES (
    v_design_id, 1, 'Backup drill design', 'Design body', '{}', '[]', v_account_id, v_api_key_id
  );
  INSERT INTO feature_design_docs (feature_id, design_doc_id)
  VALUES (v_feature_id, v_design_id);

  INSERT INTO contracts (
    project_id, design_doc_id, contract_type, name, markdown, schema_json,
    created_by_account_id, created_by_api_key_id
  ) VALUES (
    v_project_id, v_design_id, 'api', 'GET /backup-drill', 'Contract body', '{}', v_account_id, v_api_key_id
  ) RETURNING id INTO v_contract_id;
  INSERT INTO contract_versions (
    contract_id, version, status, name_snapshot, contract_type_snapshot, design_doc_id_snapshot,
    markdown_snapshot, schema_json_snapshot, created_by_account_id, created_by_api_key_id
  ) VALUES (
    v_contract_id, 1, 'draft', 'GET /backup-drill', 'api', v_design_id,
    'Contract body', '{}', v_account_id, v_api_key_id
  );

  INSERT INTO tasks (
    project_id, title, markdown, structured_json, goal, boundary_json, completion_criteria,
    created_by_account_id, created_by_api_key_id
  ) VALUES (
    v_project_id, 'Backup drill task', 'Task body', '{}', 'Prove recovery', '{"paths":["scripts/"]}',
    '["restore succeeds"]', v_account_id, v_api_key_id
  ) RETURNING id INTO v_task_id;
  INSERT INTO task_versions (
    task_id, version, markdown_snapshot, structured_json_snapshot, source_versions,
    created_by_account_id, created_by_api_key_id
  ) VALUES (
    v_task_id, 1, 'Task body', '{}', '[]', v_account_id, v_api_key_id
  );
  INSERT INTO feature_tasks (feature_id, task_id) VALUES (v_feature_id, v_task_id);
  INSERT INTO task_requirements (task_id, requirement_id) VALUES (v_task_id, v_requirement_id);
  INSERT INTO task_design_docs (task_id, design_doc_id) VALUES (v_task_id, v_design_id);

  INSERT INTO test_cases (
    project_id, task_id, requirement_id, feature_id, title, expected_result,
    created_by_account_id, created_by_api_key_id
  ) VALUES (
    v_project_id, v_task_id, v_requirement_id, v_feature_id, 'Backup drill test', 'pass', v_account_id, v_api_key_id
  ) RETURNING id INTO v_test_case_id;
  INSERT INTO test_runs (
    project_id, test_case_id, task_id, status, actual_result,
    executed_by_account_id, executed_by_api_key_id
  ) VALUES (
    v_project_id, v_test_case_id, v_task_id, 'passed', 'pass', v_account_id, v_api_key_id
  );
  INSERT INTO reviews (
    project_id, target_type, target_id, target_version, status, comments,
    reviewed_by_account_id, reviewed_by_api_key_id
  ) VALUES (
    v_project_id, 'requirement', v_requirement_id, 1, 'commented', 'Backup drill review',
    v_account_id, v_api_key_id
  );
  INSERT INTO issues (
    project_id, title, source_type, severity, status, owner_account_id, metadata
  ) VALUES (
    v_project_id, 'Backup drill issue', 'manual', 'low', 'open', v_account_id, '{}'
  );

  SELECT id INTO v_canvas_view_id FROM canvas_views WHERE project_id = v_project_id ORDER BY created_at LIMIT 1;
  INSERT INTO canvas_nodes (project_id, canvas_view_id, entity_type, entity_id, x, y)
  VALUES (v_project_id, v_canvas_view_id, 'requirement', v_requirement_id, 10, 20)
  RETURNING id INTO v_requirement_node_id;
  INSERT INTO canvas_nodes (project_id, canvas_view_id, entity_type, entity_id, x, y)
  VALUES (v_project_id, v_canvas_view_id, 'feature', v_feature_id, 30, 40)
  RETURNING id INTO v_feature_node_id;
  INSERT INTO canvas_edges (
    project_id, canvas_view_id, source_node_id, target_node_id, relation_type
  ) VALUES (
    v_project_id, v_canvas_view_id, v_requirement_node_id, v_feature_node_id, 'contains'
  );
END
$$;
SQL

assert_rejected() {
  local label="$1"
  shift
  local status=0
  set +e
  "$@" >/dev/null 2>&1
  status=$?
  set -e
  if [[ $status -eq 0 ]]; then
    printf '%s 未拒绝无效输入\n' "$label" >&2
    return 1
  fi
  if [[ $status -ne 1 ]]; then
    printf '%s 未以预期业务错误退出: status=%s\n' "$label" "$status" >&2
    return 1
  fi
}

for script in backup.sh verify-backup.sh restore.sh restore-drill.sh test-backup-restore.sh; do
  bash -n "${script_dir}/${script}"
done
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck \
    "${script_dir}/backup.sh" \
    "${script_dir}/verify-backup.sh" \
    "${script_dir}/restore.sh" \
    "${script_dir}/restore-drill.sh" \
    "${script_dir}/test-backup-restore.sh"
else
  printf 'shellcheck 未安装，已跳过；bash -n 已通过\n'
fi

export BACKUP_DIR="$workspace"
export BACKUP_PREFIX='collab_script_test'
export RETENTION_DAYS=0
export DB_NAME="$test_database"

backup_output="$(run_timed "${script_dir}/backup.sh")"
artifact="$(printf '%s\n' "$backup_output" | awk -F= '$1 == "BACKUP_ARTIFACT" { print substr($0, index($0, "=") + 1) }')"
manifest="$(printf '%s\n' "$backup_output" | awk -F= '$1 == "BACKUP_MANIFEST" { print substr($0, index($0, "=") + 1) }')"
[[ -n "$artifact" && -f "$artifact" ]] || { printf '测试未找到备份归档\n' >&2; exit 1; }
[[ -n "$manifest" && -f "$manifest" ]] || { printf '测试未找到 Manifest\n' >&2; exit 1; }

run_timed "${script_dir}/verify-backup.sh" --manifest "$manifest" -- "$artifact"
run_timed "${script_dir}/restore-drill.sh" --manifest "$manifest" -- "$artifact"

duplicate_manifest="${workspace}/duplicate.manifest"
{
  printf 'sha256=\n'
  cat "$manifest"
} > "$duplicate_manifest"
assert_rejected 'verify-backup 重复字段检查' run_timed \
  "${script_dir}/verify-backup.sh" --manifest "$duplicate_manifest" -- "$artifact"

count_manifest="${workspace}/count-mismatch.manifest"
awk -F= '
  $1 == "source_count_accounts" { print $1 "=" ($2 + 1); next }
  { print }
' "$manifest" > "$count_manifest"
assert_rejected 'restore-drill 源计数检查' run_timed \
  "${script_dir}/restore-drill.sh" --manifest "$count_manifest" -- "$artifact"

BACKUP_S3_URI='' BACKUP_S3_SSE='AES256' \
  assert_rejected 'backup S3 配置检查' run_timed "${script_dir}/backup.sh"

assert_rejected 'restore live collab 门禁' run_timed \
  "${script_dir}/restore.sh" --target-db collab --manifest "$manifest" -- "$artifact"
assert_rejected 'restore 已有数据库门禁' run_timed \
  "${script_dir}/restore.sh" --target-db "$test_database" --manifest "$manifest" -- "$artifact"
assert_rejected 'restore 系统数据库门禁' run_timed \
  "${script_dir}/restore.sh" --target-db postgres --confirm-destructive \
  --manifest "$manifest" -- "$artifact"

run_timed "${script_dir}/restore.sh" --target-db "$test_database" --confirm-destructive \
  --manifest "$manifest" -- "$artifact"

original="${artifact}.untampered"
cp "$artifact" "$original"
printf 'tamper' >> "$artifact"
assert_rejected 'verify-backup 归档篡改检查' run_timed \
  "${script_dir}/verify-backup.sh" --manifest "$manifest" -- "$artifact"
mv "$original" "$artifact"
run_timed "${script_dir}/verify-backup.sh" --manifest "$manifest" -- "$artifact" >/dev/null

printf 'BACKUP_RESTORE_SCRIPT_TEST_OK=1\n'
