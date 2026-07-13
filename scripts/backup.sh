#!/usr/bin/env bash
set -Eeuo pipefail

umask 077

die() {
  printf 'backup: %s\n' "$*" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "缺少命令: $1"
}

require_boolean() {
  local name="$1"
  local value="$2"
  [[ "$value" == 'true' || "$value" == 'false' ]] || die "$name 只能是 true 或 false"
}

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    die '缺少 sha256sum 或 shasum'
  fi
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

file_size() {
  if stat -c '%s' "$1" >/dev/null 2>&1; then
    stat -c '%s' "$1"
  else
    stat -f '%z' "$1"
  fi
}

DATABASE_URL="${DATABASE_URL:-}"
POSTGRES_CONTAINER="${POSTGRES_CONTAINER:-}"
POSTGRES_SERVICE="${POSTGRES_SERVICE:-postgres}"
DB_USER="${DB_USER:-collab}"
DB_NAME="${DB_NAME:-collab}"
BACKUP_COMMAND_TIMEOUT_SECONDS="${BACKUP_COMMAND_TIMEOUT_SECONDS:-3600}"
BACKUP_SNAPSHOT_TIMEOUT_SECONDS="${BACKUP_SNAPSHOT_TIMEOUT_SECONDS:-30}"
critical_tables=(
  accounts api_keys projects requirements features design_docs contracts tasks
  changesets test_runs reviews issues timeline_events audit_logs event_outbox
  canvas_views canvas_nodes canvas_edges schema_migrations
  review_rounds work_assignments workflow_stage_revisions workflow_stage_revision_bases
)

[[ "$BACKUP_COMMAND_TIMEOUT_SECONDS" =~ ^[1-9][0-9]*$ ]] || \
  die 'BACKUP_COMMAND_TIMEOUT_SECONDS 必须是正整数'
[[ "$BACKUP_SNAPSHOT_TIMEOUT_SECONDS" =~ ^[1-9][0-9]*$ ]] || \
  die 'BACKUP_SNAPSHOT_TIMEOUT_SECONDS 必须是正整数'
require_command timeout

run_timed() {
  timeout --foreground "${BACKUP_COMMAND_TIMEOUT_SECONDS}s" "$@"
}

if [[ -n "$DATABASE_URL" ]]; then
  require_command pg_dump
  require_command pg_restore
  require_command psql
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

dump_database() {
  local output="$1"
  local snapshot="$2"
  case "$DB_MODE" in
    direct)
      run_timed pg_dump --dbname="$DATABASE_URL" --format=custom --snapshot="$snapshot" \
        --no-owner --no-privileges > "$output"
      ;;
    container)
      run_timed docker exec "$POSTGRES_CONTAINER" \
        pg_dump -U "$DB_USER" -d "$DB_NAME" --format=custom --snapshot="$snapshot" \
          --no-owner --no-privileges > "$output"
      ;;
    compose)
      run_timed docker compose exec -T "$POSTGRES_SERVICE" \
        pg_dump -U "$DB_USER" -d "$DB_NAME" --format=custom --snapshot="$snapshot" \
          --no-owner --no-privileges > "$output"
      ;;
  esac
}

validate_archive() {
  local archive="$1"
  case "$DB_MODE" in
    direct)
      run_timed pg_restore --list "$archive" >/dev/null
      ;;
    container)
      run_timed docker exec -i "$POSTGRES_CONTAINER" pg_restore --list < "$archive" >/dev/null
      ;;
    compose)
      run_timed docker compose exec -T "$POSTGRES_SERVICE" pg_restore --list < "$archive" >/dev/null
      ;;
  esac
}

BACKUP_DIR="${BACKUP_DIR:-./backups}"
BACKUP_PREFIX="${BACKUP_PREFIX:-collab}"
RETENTION_DAYS="${RETENTION_DAYS:-30}"
BACKUP_AGE_RECIPIENT="${BACKUP_AGE_RECIPIENT:-}"
BACKUP_REQUIRE_ENCRYPTION="${BACKUP_REQUIRE_ENCRYPTION:-false}"
BACKUP_S3_URI="${BACKUP_S3_URI:-}"
BACKUP_REQUIRE_UPLOAD="${BACKUP_REQUIRE_UPLOAD:-false}"
BACKUP_S3_SSE="${BACKUP_S3_SSE:-}"
BACKUP_S3_KMS_KEY_ID="${BACKUP_S3_KMS_KEY_ID:-}"

[[ "$BACKUP_PREFIX" =~ ^[A-Za-z0-9._-]+$ ]] || die 'BACKUP_PREFIX 只能包含字母、数字、点、下划线和连字符'
[[ "$RETENTION_DAYS" =~ ^[0-9]+$ ]] || die 'RETENTION_DAYS 必须是非负整数'
require_boolean BACKUP_REQUIRE_ENCRYPTION "$BACKUP_REQUIRE_ENCRYPTION"
require_boolean BACKUP_REQUIRE_UPLOAD "$BACKUP_REQUIRE_UPLOAD"

if [[ "$BACKUP_REQUIRE_ENCRYPTION" == 'true' && -z "$BACKUP_AGE_RECIPIENT" ]]; then
  die '要求加密但未配置 BACKUP_AGE_RECIPIENT'
fi
if [[ -n "$BACKUP_AGE_RECIPIENT" ]]; then
  require_command age
fi
if [[ "$BACKUP_REQUIRE_UPLOAD" == 'true' && -z "$BACKUP_S3_URI" ]]; then
  die '要求上传但未配置 BACKUP_S3_URI'
fi
if [[ -n "$BACKUP_S3_SSE" && -z "$BACKUP_S3_URI" ]]; then
  die '配置 BACKUP_S3_SSE 时必须同时配置 BACKUP_S3_URI'
fi
if [[ -n "$BACKUP_S3_URI" ]]; then
  [[ "$BACKUP_S3_URI" == s3://* ]] || die 'BACKUP_S3_URI 必须使用 s3:// URI'
  require_command aws
fi
case "$BACKUP_S3_SSE" in
  ''|'AES256'|'aws:kms') ;;
  *) die 'BACKUP_S3_SSE 只能为空、AES256 或 aws:kms' ;;
esac
if [[ "$BACKUP_S3_SSE" == 'aws:kms' && -z "$BACKUP_S3_KMS_KEY_ID" ]]; then
  die 'BACKUP_S3_SSE=aws:kms 时必须配置 BACKUP_S3_KMS_KEY_ID'
fi
if [[ -n "$BACKUP_S3_KMS_KEY_ID" && "$BACKUP_S3_SSE" != 'aws:kms' ]]; then
  die 'BACKUP_S3_KMS_KEY_ID 仅可与 BACKUP_S3_SSE=aws:kms 一起使用'
fi

mkdir -p "$BACKUP_DIR"
[[ -d "$BACKUP_DIR" && -w "$BACKUP_DIR" ]] || die "备份目录不可写: $BACKUP_DIR"

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
base="${BACKUP_PREFIX}_${stamp}_$$"
plain_temp="$(mktemp "${BACKUP_DIR}/.${base}.plain.XXXXXX")"
artifact_temp=''
manifest_temp=''
published_target=''
backup_completed='false'
snapshot_in_fd=''
snapshot_out_fd=''
snapshot_pid=''
snapshot_pipe_dir=''

abort_snapshot_session() {
  if [[ -n "$snapshot_in_fd" ]]; then
    printf '%s\n' 'ROLLBACK;' '\q' >&"$snapshot_in_fd" 2>/dev/null || true
    exec {snapshot_in_fd}>&- || true
    snapshot_in_fd=''
  fi
  if [[ -n "$snapshot_out_fd" ]]; then
    exec {snapshot_out_fd}<&- || true
    snapshot_out_fd=''
  fi
  if [[ -n "$snapshot_pid" ]]; then
    kill -TERM "$snapshot_pid" 2>/dev/null || true
    sleep 0.1
    kill -KILL "$snapshot_pid" 2>/dev/null || true
    wait "$snapshot_pid" 2>/dev/null || true
    snapshot_pid=''
  fi
  if [[ -n "$snapshot_pipe_dir" ]]; then
    rm -rf "$snapshot_pipe_dir"
    snapshot_pipe_dir=''
  fi
}

cleanup() {
  abort_snapshot_session
  [[ -z "$plain_temp" ]] || rm -f "$plain_temp"
  [[ -z "$artifact_temp" ]] || rm -f "$artifact_temp"
  [[ -z "$manifest_temp" ]] || rm -f "$manifest_temp"
  if [[ "$backup_completed" != 'true' && -n "$published_target" ]]; then
    rm -f "$published_target"
  fi
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

snapshot_pipe_dir="$(mktemp -d "${BACKUP_DIR}/.${base}.snapshot.XXXXXX")"
snapshot_input="${snapshot_pipe_dir}/input"
snapshot_output="${snapshot_pipe_dir}/output"
mkfifo "$snapshot_input" "$snapshot_output"

case "$DB_MODE" in
  direct)
    run_timed psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -Atq -F $'\t' \
      < "$snapshot_input" > "$snapshot_output" &
    ;;
  container)
    run_timed docker exec -i "$POSTGRES_CONTAINER" \
      psql -U "$DB_USER" -d "$DB_NAME" -X -v ON_ERROR_STOP=1 -Atq -F $'\t' \
      < "$snapshot_input" > "$snapshot_output" &
    ;;
  compose)
    run_timed docker compose exec -T "$POSTGRES_SERVICE" \
      psql -U "$DB_USER" -d "$DB_NAME" -X -v ON_ERROR_STOP=1 -Atq -F $'\t' \
      < "$snapshot_input" > "$snapshot_output" &
    ;;
esac
snapshot_pid="$!"
exec {snapshot_in_fd}>"$snapshot_input"
exec {snapshot_out_fd}<"$snapshot_output"
rm -f "$snapshot_input" "$snapshot_output"
rmdir "$snapshot_pipe_dir"
snapshot_pipe_dir=''

inventory_count_sql=''
for table in "${critical_tables[@]}"; do
  inventory_count_sql+=", (SELECT count(*) FROM ${table})"
done
printf '%s\n' \
  'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;' \
  "SELECT pg_export_snapshot(),
          current_setting('server_version'),
          COALESCE((SELECT max(name) FROM schema_migrations), 'none'),
          current_database()
          ${inventory_count_sql};" >&"$snapshot_in_fd"
IFS=$'\t' read -r -t "$BACKUP_SNAPSHOT_TIMEOUT_SECONDS" -a inventory_values \
  <&"$snapshot_out_fd" || die '导出 PostgreSQL 一致性快照及库存超时或失败'
expected_inventory_fields=$((4 + ${#critical_tables[@]}))
[[ "${#inventory_values[@]}" -eq "$expected_inventory_fields" ]] || \
  die "PostgreSQL 快照库存字段数量不符合预期: expected=$expected_inventory_fields actual=${#inventory_values[@]}"
snapshot_id="${inventory_values[0]}"
postgres_version="${inventory_values[1]}"
migration_head="${inventory_values[2]}"
source_database="${inventory_values[3]}"
[[ "$snapshot_id" =~ ^[0-9A-Fa-f-]+$ ]] || die 'PostgreSQL 返回了非法快照标识'
declare -A source_counts=()
for index in "${!critical_tables[@]}"; do
  table="${critical_tables[$index]}"
  count="${inventory_values[$((index + 4))]}"
  [[ "$count" =~ ^[0-9]+$ ]] || die "数据库计数无效: table=$table count=$count"
  source_counts["$table"]="$count"
done

dump_database "$plain_temp" "$snapshot_id"
printf '%s\n' 'COMMIT;' '\q' >&"$snapshot_in_fd"
exec {snapshot_in_fd}>&-
snapshot_in_fd=''
exec {snapshot_out_fd}<&-
snapshot_out_fd=''
snapshot_deadline=$((SECONDS + BACKUP_SNAPSHOT_TIMEOUT_SECONDS))
while kill -0 "$snapshot_pid" 2>/dev/null; do
  if ((SECONDS >= snapshot_deadline)); then
    kill -TERM "$snapshot_pid" 2>/dev/null || true
    sleep 0.1
    kill -KILL "$snapshot_pid" 2>/dev/null || true
    wait "$snapshot_pid" 2>/dev/null || true
    snapshot_pid=''
    die 'PostgreSQL 快照会话提交超时'
  fi
  sleep 0.1
done
if ! wait "$snapshot_pid"; then
  snapshot_pid=''
  die 'PostgreSQL 快照会话提交失败'
fi
snapshot_pid=''

[[ -s "$plain_temp" ]] || die 'pg_dump 未生成非空归档'
validate_archive "$plain_temp"

plaintext_sha256="$(sha256_file "$plain_temp")"
plaintext_size="$(file_size "$plain_temp")"
created_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

for value in "$postgres_version" "$migration_head" "$source_database"; do
  [[ "$value" != *$'\n'* && "$value" != *$'\r'* && "$value" != *$'\t'* && -n "$value" ]] || \
    die '数据库元数据必须是不含制表符的非空单行文本'
done

source_inventory_sha256="$({
  printf 'migration_head=%s\n' "$migration_head"
  for table in "${critical_tables[@]}"; do
    printf 'source_count_%s=%s\n' "$table" "${source_counts[$table]}"
  done
} | sha256_stdin)"

if [[ -n "$BACKUP_AGE_RECIPIENT" ]]; then
  artifact_name="${base}.dump.age"
  artifact_temp="$(mktemp "${BACKUP_DIR}/.${base}.age.XXXXXX")"
  run_timed age --encrypt --recipient "$BACKUP_AGE_RECIPIENT" "$plain_temp" > "$artifact_temp"
  [[ -s "$artifact_temp" ]] || die 'age 未生成非空加密归档'
  encryption='age'
else
  artifact_name="${base}.dump"
  artifact_temp="$plain_temp"
  encryption='none'
fi

target="${BACKUP_DIR}/${artifact_name}"
manifest="${target}.manifest"
[[ ! -e "$target" && ! -e "$manifest" ]] || die "目标备份已存在: $target"

artifact_sha256="$(sha256_file "$artifact_temp")"
artifact_size="$(file_size "$artifact_temp")"
if [[ "$encryption" == 'age' ]]; then
  rm -f "$plain_temp"
  plain_temp=''
fi
manifest_temp="$(mktemp "${BACKUP_DIR}/.${base}.manifest.XXXXXX")"
{
  printf 'manifest_version=3\n'
  printf 'artifact_filename=%s\n' "$artifact_name"
  printf 'sha256=%s\n' "$artifact_sha256"
  printf 'size_bytes=%s\n' "$artifact_size"
  printf 'plaintext_sha256=%s\n' "$plaintext_sha256"
  printf 'plaintext_size_bytes=%s\n' "$plaintext_size"
  printf 'created_at=%s\n' "$created_at"
  printf 'postgres_version=%s\n' "$postgres_version"
  printf 'migration_head=%s\n' "$migration_head"
  printf 'source_database=%s\n' "$source_database"
  for table in "${critical_tables[@]}"; do
    printf 'source_count_%s=%s\n' "$table" "${source_counts[$table]}"
  done
  printf 'source_inventory_sha256=%s\n' "$source_inventory_sha256"
  printf 'dump_format=postgresql-custom\n'
  printf 'encryption=%s\n' "$encryption"
} > "$manifest_temp"

# Manifest 最后发布，是一组备份完整可消费的提交标记。
mv "$artifact_temp" "$target"
published_target="$target"
artifact_temp=''
if [[ "$plain_temp" == "$target" ]]; then
  plain_temp=''
elif [[ "$encryption" == 'none' ]]; then
  plain_temp=''
fi
mv "$manifest_temp" "$manifest"
manifest_temp=''
backup_completed='true'

if [[ -n "$BACKUP_S3_URI" ]]; then
  destination="${BACKUP_S3_URI%/}"
  aws_args=(s3 cp)
  if [[ -n "$BACKUP_S3_SSE" ]]; then
    aws_args+=(--sse "$BACKUP_S3_SSE")
  fi
  if [[ "$BACKUP_S3_SSE" == 'aws:kms' ]]; then
    aws_args+=(--sse-kms-key-id "$BACKUP_S3_KMS_KEY_ID")
  fi
  run_timed aws "${aws_args[@]}" "$target" "${destination}/${artifact_name}"
  run_timed aws "${aws_args[@]}" "$manifest" "${destination}/$(basename "$manifest")"
fi

find "$BACKUP_DIR" -maxdepth 1 -type f \
  \( -name "${BACKUP_PREFIX}_*.dump" -o -name "${BACKUP_PREFIX}_*.dump.age" -o \
     -name "${BACKUP_PREFIX}_*.dump.manifest" -o -name "${BACKUP_PREFIX}_*.dump.age.manifest" \) \
  -mtime "+${RETENTION_DAYS}" -delete

printf 'BACKUP_ARTIFACT=%s\n' "$target"
printf 'BACKUP_MANIFEST=%s\n' "$manifest"
printf '备份完成: %s (%s bytes, sha256:%s)\n' "$target" "$artifact_size" "$artifact_sha256"
