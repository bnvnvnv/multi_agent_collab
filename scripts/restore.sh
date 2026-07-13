#!/usr/bin/env bash
set -Eeuo pipefail

umask 077

die() {
  printf 'restore: %s\n' "$*" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "缺少命令: $1"
}

RESTORE_COMMAND_TIMEOUT_SECONDS="${RESTORE_COMMAND_TIMEOUT_SECONDS:-${BACKUP_COMMAND_TIMEOUT_SECONDS:-3600}}"
[[ "$RESTORE_COMMAND_TIMEOUT_SECONDS" =~ ^[1-9][0-9]*$ ]] || \
  die 'RESTORE_COMMAND_TIMEOUT_SECONDS 必须是正整数'
require_command timeout

run_timed() {
  timeout --foreground "${RESTORE_COMMAND_TIMEOUT_SECONDS}s" "$@"
}

usage() {
  cat >&2 <<'EOF'
用法: restore.sh [--target-db NAME] [--manifest FILE] [--identity FILE]
                  [--confirm-destructive] BACKUP

默认创建随机 collab_restore_* 数据库。覆盖任何已有数据库都必须显式传
--confirm-destructive；目标名 collab 无论是否存在都必须传该参数。
EOF
  exit 2
}

target_db=''
manifest=''
identity="${BACKUP_AGE_IDENTITY:-}"
confirm_destructive='false'
artifact=''

while (($#)); do
  case "$1" in
    --target-db)
      (($# >= 2)) || usage
      target_db="$2"
      shift 2
      ;;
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
    --confirm-destructive)
      confirm_destructive='true'
      shift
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
[[ -f "$artifact" ]] || die "备份文件不存在: $artifact"
[[ -n "$manifest" ]] || manifest="${artifact}.manifest"
[[ -f "$manifest" ]] || die "Manifest 不存在: $manifest"

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
verify_args=(--manifest "$manifest")
if [[ -n "$identity" ]]; then
  verify_args+=(--identity "$identity")
fi
run_timed "${script_dir}/verify-backup.sh" "${verify_args[@]}" -- "$artifact"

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

encryption="$(manifest_value encryption)"
expected_migration_head="$(manifest_value migration_head)"
manifest_version="$(manifest_value manifest_version)"

DATABASE_URL="${DATABASE_URL:-}"
POSTGRES_CONTAINER="${POSTGRES_CONTAINER:-}"
POSTGRES_SERVICE="${POSTGRES_SERVICE:-postgres}"
DB_USER="${DB_USER:-collab}"
MAINTENANCE_DB="${MAINTENANCE_DB:-postgres}"

connection_url_for_db() {
  local database="$1"
  local raw="$DATABASE_URL"
  local query=''
  [[ "$raw" =~ ^postgres(ql)?://.+/[^/?]+(\?.*)?$ ]] || \
    die 'DATABASE_URL 模式要求 URL 显式包含数据库路径'
  if [[ "$raw" == *'?'* ]]; then
    query="?${raw#*\?}"
    raw="${raw%%\?*}"
  fi
  printf '%s/%s%s' "${raw%/*}" "$database" "$query"
}

if [[ -n "$DATABASE_URL" ]]; then
  require_command psql
  require_command createdb
  require_command dropdb
  require_command pg_restore
  DB_MODE='direct'
elif [[ -n "$POSTGRES_CONTAINER" ]]; then
  require_command docker
  run_timed docker inspect "$POSTGRES_CONTAINER" >/dev/null 2>&1 || \
    die "PostgreSQL 容器不存在或检查超时: $POSTGRES_CONTAINER"
  DB_MODE='container'
else
  require_command docker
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

database_exists() {
  local count=''
  count="$(psql_scalar "$MAINTENANCE_DB" "SELECT count(*) FROM pg_database WHERE datname = '${1}'")" || \
    die "无法检查目标数据库是否存在: $1"
  [[ "$count" == '0' || "$count" == '1' ]] || die "目标数据库存在性结果无效: $count"
  [[ "$count" == '1' ]]
}

create_database() {
  local database="$1"
  case "$DB_MODE" in
    direct)
      run_timed createdb --maintenance-db="$(connection_url_for_db "$MAINTENANCE_DB")" \
        --template=template0 "$database"
      ;;
    container)
      run_timed docker exec "$POSTGRES_CONTAINER" \
        createdb -U "$DB_USER" --maintenance-db="$MAINTENANCE_DB" --template=template0 "$database"
      ;;
    compose)
      run_timed docker compose exec -T "$POSTGRES_SERVICE" \
        createdb -U "$DB_USER" --maintenance-db="$MAINTENANCE_DB" --template=template0 "$database"
      ;;
  esac
}

drop_database() {
  local database="$1"
  case "$DB_MODE" in
    direct)
      run_timed dropdb --maintenance-db="$(connection_url_for_db "$MAINTENANCE_DB")" \
        --if-exists --force "$database"
      ;;
    container)
      run_timed docker exec "$POSTGRES_CONTAINER" \
        dropdb -U "$DB_USER" --maintenance-db="$MAINTENANCE_DB" --if-exists --force "$database"
      ;;
    compose)
      run_timed docker compose exec -T "$POSTGRES_SERVICE" \
        dropdb -U "$DB_USER" --maintenance-db="$MAINTENANCE_DB" --if-exists --force "$database"
      ;;
  esac
}

restore_database() {
  local database="$1"
  local archive="$2"
  case "$DB_MODE" in
    direct)
      run_timed pg_restore --dbname="$(connection_url_for_db "$database")" \
        --exit-on-error --no-owner --no-privileges "$archive"
      ;;
    container)
      run_timed docker exec -i "$POSTGRES_CONTAINER" \
        pg_restore -U "$DB_USER" -d "$database" --exit-on-error --no-owner --no-privileges < "$archive"
      ;;
    compose)
      run_timed docker compose exec -T "$POSTGRES_SERVICE" \
        pg_restore -U "$DB_USER" -d "$database" --exit-on-error --no-owner --no-privileges < "$archive"
      ;;
  esac
}

if [[ -z "$target_db" ]]; then
  target_db="collab_restore_$(date -u +%Y%m%d%H%M%S)_$$_${RANDOM}"
fi
[[ "$target_db" =~ ^[A-Za-z_][A-Za-z0-9_]{0,62}$ ]] || die '目标数据库名不合法'
case "$target_db" in
  postgres|template0|template1) die "禁止恢复到系统数据库: $target_db" ;;
esac
if [[ "$target_db" == 'collab' && "$confirm_destructive" != 'true' ]]; then
  die '恢复到 live collab 必须显式传 --confirm-destructive'
fi

plain_archive="$artifact"
decrypted_temp=''
if [[ "$encryption" == 'age' ]]; then
  [[ -n "$identity" && -r "$identity" ]] || die 'age 归档必须通过 --identity 或 BACKUP_AGE_IDENTITY 提供可读私钥'
  require_command age
  decrypted_temp="$(mktemp "$(dirname "$artifact")/.restore.$$.XXXXXX")"
  run_timed age --decrypt --identity "$identity" "$artifact" > "$decrypted_temp"
  plain_archive="$decrypted_temp"
fi

target_preexisted='false'
target_created_by_us='false'
restore_succeeded='false'
cleanup() {
  local status=$?
  [[ -z "$decrypted_temp" ]] || rm -f "$decrypted_temp"
  if [[ $status -ne 0 && "$target_preexisted" == 'false' && \
        "$target_created_by_us" == 'true' && "$restore_succeeded" == 'false' ]]; then
    if ! drop_database "$target_db" >/dev/null 2>&1; then
      printf 'restore: 警告: 无法清理失败恢复创建的数据库: %s\n' "$target_db" >&2
    fi
  fi
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

if database_exists "$target_db"; then
  target_preexisted='true'
  [[ "$confirm_destructive" == 'true' ]] || die "目标数据库已存在；覆盖必须传 --confirm-destructive: $target_db"
  printf '警告: 即将删除并重建数据库 %s\n' "$target_db" >&2
  drop_database "$target_db"
fi

create_database "$target_db"
target_created_by_us='true'
restore_database "$target_db" "$plain_archive"

required_tables=(
  accounts api_keys projects requirements features design_docs contracts tasks
  changesets test_runs reviews issues timeline_events audit_logs event_outbox
  canvas_views canvas_nodes canvas_edges schema_migrations
)
if [[ "$manifest_version" == '3' ]]; then
  required_tables+=(
    review_rounds work_assignments workflow_stage_revisions workflow_stage_revision_bases
  )
fi
for table in "${required_tables[@]}"; do
  exists="$(psql_scalar "$target_db" "SELECT CASE WHEN to_regclass('public.${table}') IS NULL THEN 0 ELSE 1 END")"
  [[ "$exists" == '1' ]] || die "恢复目标缺少关键表: $table"
  expected_count="$(manifest_value "source_count_${table}")"
  actual_count="$(psql_scalar "$target_db" "SELECT count(*) FROM ${table}")"
  [[ "$expected_count" =~ ^[0-9]+$ && "$actual_count" =~ ^[0-9]+$ ]] || \
    die "恢复计数无效: table=$table expected=$expected_count actual=$actual_count"
  [[ "$actual_count" == "$expected_count" ]] || \
    die "恢复计数不一致: table=$table expected=$expected_count actual=$actual_count"
done
actual_migration_head="$(psql_scalar "$target_db" "SELECT COALESCE(max(name), 'none') FROM schema_migrations")"
[[ "$actual_migration_head" == "$expected_migration_head" ]] || \
  die "migration head 不一致: expected=$expected_migration_head actual=$actual_migration_head"

restore_succeeded='true'
printf 'RESTORED_DATABASE=%s\n' "$target_db"
printf '恢复完成并通过结构与关键表计数校验: %s -> %s\n' "$artifact" "$target_db"
