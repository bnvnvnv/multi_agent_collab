#!/usr/bin/env bash
set -Eeuo pipefail

die() {
  printf 'restore-drill: %s\n' "$*" >&2
  exit 1
}

usage() {
  printf '用法: restore-drill.sh [--manifest FILE] [--identity FILE] BACKUP\n' >&2
  exit 2
}

RESTORE_DRILL_COMMAND_TIMEOUT_SECONDS="${RESTORE_DRILL_COMMAND_TIMEOUT_SECONDS:-${RESTORE_COMMAND_TIMEOUT_SECONDS:-${BACKUP_COMMAND_TIMEOUT_SECONDS:-3600}}}"
[[ "$RESTORE_DRILL_COMMAND_TIMEOUT_SECONDS" =~ ^[1-9][0-9]*$ ]] || \
  die 'RESTORE_DRILL_COMMAND_TIMEOUT_SECONDS 必须是正整数'
command -v timeout >/dev/null 2>&1 || die '缺少命令: timeout'

run_timed() {
  timeout --foreground "${RESTORE_DRILL_COMMAND_TIMEOUT_SECONDS}s" "$@"
}

artifact=''
manifest=''
identity="${BACKUP_AGE_IDENTITY:-}"
while (($#)); do
  case "$1" in
    --manifest)
      (($# >= 2)) || usage
      manifest="$2"
      shift 2
      ;;
    --identity)
      (($# >= 2)) || usage
      identity="$2"
      shift 2
      ;;
    --)
      shift
      (($# == 1)) || usage
      artifact="$1"
      shift
      ;;
    -*) usage ;;
    *)
      [[ -z "$artifact" ]] || usage
      artifact="$1"
      shift
      ;;
  esac
done
[[ -n "$artifact" ]] || usage
[[ -n "$manifest" ]] || manifest="${artifact}.manifest"

DATABASE_URL="${DATABASE_URL:-}"
POSTGRES_CONTAINER="${POSTGRES_CONTAINER:-}"
POSTGRES_SERVICE="${POSTGRES_SERVICE:-postgres}"
DB_USER="${DB_USER:-collab}"
MAINTENANCE_DB="${MAINTENANCE_DB:-postgres}"
target_db="collab_drill_$(date -u +%Y%m%d%H%M%S)_$$_${RANDOM}"
drill_database_owned='false'
[[ "$target_db" =~ ^[A-Za-z_][A-Za-z0-9_]{0,62}$ ]] || die '生成的演练数据库名不合法'

connection_url_for_db() {
  local database="$1"
  local raw="$DATABASE_URL"
  local query=''
  [[ "$raw" =~ ^postgres(ql)?://.+/[^/?]+(\?.*)?$ ]] || die 'DATABASE_URL 模式要求 URL 显式包含数据库路径'
  if [[ "$raw" == *'?'* ]]; then
    query="?${raw#*\?}"
    raw="${raw%%\?*}"
  fi
  printf '%s/%s%s' "${raw%/*}" "$database" "$query"
}

if [[ -n "$DATABASE_URL" ]]; then
  command -v psql >/dev/null 2>&1 || die '缺少命令: psql'
  command -v dropdb >/dev/null 2>&1 || die '缺少命令: dropdb'
  DB_MODE='direct'
elif [[ -n "$POSTGRES_CONTAINER" ]]; then
  command -v docker >/dev/null 2>&1 || die '缺少命令: docker'
  run_timed docker inspect "$POSTGRES_CONTAINER" >/dev/null 2>&1 || \
    die "PostgreSQL 容器不存在或检查超时: $POSTGRES_CONTAINER"
  DB_MODE='container'
else
  command -v docker >/dev/null 2>&1 || die '缺少命令: docker'
  run_timed docker compose version >/dev/null 2>&1 || die 'docker compose 不可用或检查超时'
  DB_MODE='compose'
fi

psql_scalar() {
  local database="$1"
  local sql="$2"
  case "$DB_MODE" in
    direct)
      run_timed psql "$(connection_url_for_db "$database")" -X -v ON_ERROR_STOP=1 -Atqc "$sql"
      ;;
    container)
      run_timed docker exec "$POSTGRES_CONTAINER" \
        psql -U "$DB_USER" -d "$database" -X -v ON_ERROR_STOP=1 -Atqc "$sql"
      ;;
    compose)
      run_timed docker compose exec -T "$POSTGRES_SERVICE" \
        psql -U "$DB_USER" -d "$database" -X -v ON_ERROR_STOP=1 -Atqc "$sql"
      ;;
  esac
}

drop_drill_database() {
  case "$DB_MODE" in
    direct)
      run_timed dropdb --maintenance-db="$(connection_url_for_db "$MAINTENANCE_DB")" \
        --if-exists --force "$target_db"
      ;;
    container)
      run_timed docker exec "$POSTGRES_CONTAINER" \
        dropdb -U "$DB_USER" --maintenance-db="$MAINTENANCE_DB" --if-exists --force "$target_db"
      ;;
    compose)
      run_timed docker compose exec -T "$POSTGRES_SERVICE" \
        dropdb -U "$DB_USER" --maintenance-db="$MAINTENANCE_DB" --if-exists --force "$target_db"
      ;;
  esac
}

cleanup() {
  local status=$?
  trap - EXIT
  if [[ "$drill_database_owned" == 'true' ]] && ! drop_drill_database >/dev/null 2>&1; then
    printf 'restore-drill: 无法清理演练数据库: %s\n' "$target_db" >&2
    status=1
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

if [[ "$(psql_scalar "$MAINTENANCE_DB" "SELECT count(*) FROM pg_database WHERE datname = '${target_db}'")" != '0' ]]; then
  die "随机演练数据库已存在: $target_db"
fi

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
restore_args=(--target-db "$target_db" --manifest "$manifest")
if [[ -n "$identity" ]]; then
  restore_args+=(--identity "$identity")
fi
run_timed "${script_dir}/restore.sh" "${restore_args[@]}" -- "$artifact"
drill_database_owned='true'

manifest_value() {
  local wanted="$1"
  local key=''
  local value=''
  while IFS='=' read -r key value || [[ -n "$key" ]]; do
    if [[ "$key" == "$wanted" ]]; then
      printf '%s' "$value"
      return 0
    fi
  done < "$manifest"
  return 1
}

sha256_stdin() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 | awk '{print $1}'
  else
    die '缺少 sha256sum 或 shasum'
  fi
}

expected_head="$(manifest_value migration_head)"
expected_inventory_sha256="$(manifest_value source_inventory_sha256)"
manifest_version="$(manifest_value manifest_version)"
[[ -n "$expected_head" ]] || die 'Manifest 缺少 migration_head'

critical_tables=(
  accounts api_keys projects requirements features design_docs contracts tasks
  changesets test_runs reviews issues timeline_events audit_logs event_outbox
  canvas_views canvas_nodes canvas_edges schema_migrations
)
if [[ "$manifest_version" == '3' ]]; then
  critical_tables+=(
    review_rounds work_assignments workflow_stage_revisions workflow_stage_revision_bases
  )
fi
declare -A actual_counts=()
for table in "${critical_tables[@]}"; do
  exists="$(psql_scalar "$target_db" "SELECT CASE WHEN to_regclass('public.${table}') IS NULL THEN 0 ELSE 1 END")"
  [[ "$exists" == '1' ]] || die "演练库缺少关键表: $table"
  expected_count="$(manifest_value "source_count_${table}")"
  count="$(psql_scalar "$target_db" "SELECT count(*) FROM ${table}")"
  [[ "$expected_count" =~ ^[0-9]+$ ]] || die "Manifest 关键表计数无效: $table=$expected_count"
  [[ "$count" =~ ^[0-9]+$ ]] || die "关键表计数无效: $table=$count"
  [[ "$count" == "$expected_count" ]] || \
    die "恢复计数不一致: table=$table expected=$expected_count actual=$count"
  actual_counts["$table"]="$count"
  printf 'DRILL_COUNT_%s=%s\n' "${table^^}" "$count"
done

migration_count="${actual_counts[schema_migrations]}"
actual_head="$(psql_scalar "$target_db" "SELECT COALESCE(max(name), 'none') FROM schema_migrations")"
[[ "$migration_count" =~ ^[1-9][0-9]*$ ]] || die "schema_migrations 计数必须大于 0: $migration_count"
[[ "$actual_head" == "$expected_head" ]] || die "migration head 不一致: expected=$expected_head actual=$actual_head"

actual_inventory_sha256="$({
  printf 'migration_head=%s\n' "$actual_head"
  for table in "${critical_tables[@]}"; do
    printf 'source_count_%s=%s\n' "$table" "${actual_counts[$table]}"
  done
} | sha256_stdin)"
[[ "$actual_inventory_sha256" == "$expected_inventory_sha256" ]] || \
  die "源库存指纹不一致: expected=$expected_inventory_sha256 actual=$actual_inventory_sha256"

invalid_document_versions="$(psql_scalar "$target_db" '
  SELECT
    (SELECT count(*) FROM requirements entity
      LEFT JOIN requirement_versions revision
        ON revision.requirement_id = entity.id AND revision.version = entity.version
      WHERE entity.version < 1 OR revision.id IS NULL) +
    (SELECT count(*) FROM features entity
      LEFT JOIN feature_versions revision
        ON revision.feature_id = entity.id AND revision.version = entity.version
      WHERE entity.version < 1 OR revision.id IS NULL) +
    (SELECT count(*) FROM design_docs entity
      LEFT JOIN design_versions revision
        ON revision.design_doc_id = entity.id AND revision.version = entity.version
      WHERE entity.version < 1 OR revision.id IS NULL) +
    (SELECT count(*) FROM contracts entity
      LEFT JOIN contract_versions revision
        ON revision.contract_id = entity.id AND revision.version = entity.version
      WHERE entity.version < 1 OR revision.id IS NULL) +
    (SELECT count(*) FROM tasks entity
      LEFT JOIN task_versions revision
        ON revision.task_id = entity.id AND revision.version = entity.version
      WHERE entity.version < 1 OR revision.id IS NULL)')"
[[ "$invalid_document_versions" == '0' ]] || \
  die "发现缺失或非法的 Requirement/Feature/Design/Contract/Task 当前版本: $invalid_document_versions"

invalid_business_links="$(psql_scalar "$target_db" '
  SELECT
    (SELECT count(*) FROM api_keys api_key LEFT JOIN accounts account ON account.id = api_key.account_id
      WHERE account.id IS NULL) +
    (SELECT count(*) FROM changesets changeset JOIN tasks task ON task.id = changeset.task_id
      WHERE changeset.project_id <> task.project_id) +
    (SELECT count(*) FROM test_runs run JOIN test_cases test_case ON test_case.id = run.test_case_id
      WHERE run.project_id <> test_case.project_id) +
    (SELECT count(*) FROM canvas_nodes node JOIN canvas_views view ON view.id = node.canvas_view_id
      WHERE node.project_id <> view.project_id) +
    (SELECT count(*) FROM canvas_edges edge
      JOIN canvas_nodes source ON source.id = edge.source_node_id
      JOIN canvas_nodes target ON target.id = edge.target_node_id
      WHERE edge.project_id <> source.project_id
         OR edge.project_id <> target.project_id
         OR edge.canvas_view_id IS DISTINCT FROM source.canvas_view_id
         OR edge.canvas_view_id IS DISTINCT FROM target.canvas_view_id)')"
[[ "$invalid_business_links" == '0' ]] || \
  die "发现跨项目或孤立的关键业务关联: $invalid_business_links"

invalid_workflow_links='0'
if [[ "$manifest_version" == '3' ]]; then
  invalid_workflow_links="$(psql_scalar "$target_db" '
    SELECT
      (SELECT count(*) FROM workflow_stage_revisions revision
        LEFT JOIN requirements requirement
          ON revision.scope_type = '\''requirement'\'' AND requirement.id = revision.scope_id
        LEFT JOIN tasks task
          ON revision.scope_type = '\''task'\'' AND task.id = revision.scope_id
        WHERE (revision.scope_type = '\''requirement'\''
                 AND (requirement.id IS NULL OR requirement.project_id <> revision.project_id))
           OR (revision.scope_type = '\''task'\''
                 AND (task.id IS NULL OR task.project_id <> revision.project_id))
           OR revision.scope_type NOT IN ('\''requirement'\'', '\''task'\'')) +
      (SELECT count(*) FROM review_rounds round
        LEFT JOIN workflow_stage_revisions revision ON revision.id = round.revision_id
        WHERE round.target_type IN ('\''requirement'\'', '\''task'\'')
          AND round.target_stage IS NOT NULL
          AND (revision.id IS NULL
            OR revision.scope_type <> round.target_type
            OR revision.scope_id <> round.target_id
            OR revision.stage <> round.target_stage)) +
      (SELECT count(*) FROM workflow_stage_revision_bases basis
        LEFT JOIN workflow_stage_revisions revision ON revision.id = basis.revision_id
        LEFT JOIN review_rounds round ON round.id = basis.basis_review_round_id
        WHERE revision.id IS NULL OR round.id IS NULL OR round.status <> '\''approved'\'')')"
  [[ "$invalid_workflow_links" == '0' ]] || \
    die "发现损坏的六阶段 Revision/Review 基础链: $invalid_workflow_links"
fi

printf 'DRILL_SCHEMA_MIGRATIONS=%s\n' "$migration_count"
printf 'DRILL_INVENTORY_SHA256=%s\n' "$actual_inventory_sha256"
printf 'DRILL_DOCUMENT_VERSION_ERRORS=%s\n' "$invalid_document_versions"
printf 'DRILL_BUSINESS_LINK_ERRORS=%s\n' "$invalid_business_links"
printf 'DRILL_WORKFLOW_LINK_ERRORS=%s\n' "$invalid_workflow_links"
printf 'RESTORE_DRILL_OK=%s\n' "$target_db"
printf '恢复演练通过；临时数据库将在退出时删除\n'
