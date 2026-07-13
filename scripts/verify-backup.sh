#!/usr/bin/env bash
set -Eeuo pipefail

umask 077

die() {
  printf 'verify-backup: %s\n' "$*" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "缺少命令: $1"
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

file_size() {
  if stat -c '%s' "$1" >/dev/null 2>&1; then
    stat -c '%s' "$1"
  else
    stat -f '%z' "$1"
  fi
}

BACKUP_COMMAND_TIMEOUT_SECONDS="${BACKUP_COMMAND_TIMEOUT_SECONDS:-3600}"
[[ "$BACKUP_COMMAND_TIMEOUT_SECONDS" =~ ^[1-9][0-9]*$ ]] || \
  die 'BACKUP_COMMAND_TIMEOUT_SECONDS 必须是正整数'
require_command timeout

run_timed() {
  timeout --foreground "${BACKUP_COMMAND_TIMEOUT_SECONDS}s" "$@"
}

usage() {
  printf '用法: verify-backup.sh [--manifest FILE] [--identity FILE] BACKUP\n' >&2
  exit 2
}

manifest=''
identity="${BACKUP_AGE_IDENTITY:-}"
artifact=''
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
[[ -f "$artifact" ]] || die "备份文件不存在: $artifact"
[[ -n "$manifest" ]] || manifest="${artifact}.manifest"
[[ -f "$manifest" ]] || die "Manifest 不存在: $manifest"

manifest_version=''
artifact_filename=''
expected_sha256=''
expected_size=''
expected_plaintext_sha256=''
expected_plaintext_size=''
created_at=''
postgres_version=''
migration_head=''
source_database=''
source_inventory_sha256=''
dump_format=''
encryption=''
declare -A seen_manifest_fields=()
legacy_critical_tables=(
  accounts api_keys projects requirements features design_docs contracts tasks
  changesets test_runs reviews issues timeline_events audit_logs event_outbox
  canvas_views canvas_nodes canvas_edges schema_migrations
)
workflow_critical_tables=(
  review_rounds work_assignments workflow_stage_revisions workflow_stage_revision_bases
)
all_critical_tables=("${legacy_critical_tables[@]}" "${workflow_critical_tables[@]}")
declare -A critical_table_fields=()
declare -A source_counts=()
for table in "${all_critical_tables[@]}"; do
  critical_table_fields["source_count_${table}"]="$table"
done

set_manifest_field() {
  local name="$1"
  local value="$2"
  [[ -z "${seen_manifest_fields[$name]+x}" ]] || die "Manifest 字段重复: $name"
  seen_manifest_fields["$name"]='1'
  printf -v "$name" '%s' "$value"
}

set_manifest_count() {
  local key="$1"
  local table="${critical_table_fields[$key]}"
  local value="$2"
  [[ -z "${seen_manifest_fields[$key]+x}" ]] || die "Manifest 字段重复: $key"
  seen_manifest_fields["$key"]='1'
  source_counts["$table"]="$value"
}

key=''
value=''
while IFS='=' read -r key value || [[ -n "$key" ]]; do
  [[ -n "$key" ]] || continue
  [[ "$key" =~ ^[a-z][a-z0-9_]*$ ]] || die "Manifest key 不合法: $key"
  [[ "$value" != *$'\n'* && "$value" != *$'\r'* ]] || die "Manifest value 非单行: $key"
  case "$key" in
    manifest_version) set_manifest_field manifest_version "$value" ;;
    artifact_filename) set_manifest_field artifact_filename "$value" ;;
    sha256) set_manifest_field expected_sha256 "$value" ;;
    size_bytes) set_manifest_field expected_size "$value" ;;
    plaintext_sha256) set_manifest_field expected_plaintext_sha256 "$value" ;;
    plaintext_size_bytes) set_manifest_field expected_plaintext_size "$value" ;;
    created_at) set_manifest_field created_at "$value" ;;
    postgres_version) set_manifest_field postgres_version "$value" ;;
    migration_head) set_manifest_field migration_head "$value" ;;
    source_database) set_manifest_field source_database "$value" ;;
    source_count_*)
      [[ -n "${critical_table_fields[$key]+x}" ]] || die "Manifest 含未知计数字段: $key"
      set_manifest_count "$key" "$value"
      ;;
    source_inventory_sha256) set_manifest_field source_inventory_sha256 "$value" ;;
    dump_format) set_manifest_field dump_format "$value" ;;
    encryption) set_manifest_field encryption "$value" ;;
    *) die "Manifest 含未知字段: $key" ;;
  esac
done < "$manifest"

required_values=(
  "$manifest_version" "$artifact_filename" "$expected_sha256" "$expected_size"
  "$expected_plaintext_sha256" "$expected_plaintext_size" "$created_at" "$postgres_version"
  "$migration_head" "$source_database" "$source_inventory_sha256" "$dump_format" "$encryption"
)
for value in "${required_values[@]}"; do
  [[ -n "$value" ]] || die 'Manifest 缺少必填字段'
done

case "$manifest_version" in
  2) required_critical_tables=("${legacy_critical_tables[@]}") ;;
  3) required_critical_tables=("${all_critical_tables[@]}") ;;
  *) die "不支持的 Manifest 版本: $manifest_version" ;;
esac
[[ "$artifact_filename" == "$(basename "$artifact")" ]] || die 'Manifest 与归档文件名不匹配'
[[ "$expected_sha256" =~ ^[0-9a-f]{64}$ ]] || die 'Manifest sha256 格式错误'
[[ "$expected_plaintext_sha256" =~ ^[0-9a-f]{64}$ ]] || die 'Manifest plaintext_sha256 格式错误'
[[ "$expected_size" =~ ^[0-9]+$ && "$expected_plaintext_size" =~ ^[0-9]+$ ]] || die 'Manifest size 格式错误'
for table in "${required_critical_tables[@]}"; do
  count="${source_counts[$table]-}"
  [[ "$count" =~ ^[0-9]+$ ]] || die "Manifest 源计数缺失或格式错误: table=$table count=$count"
done
if [[ "$manifest_version" == '2' ]]; then
  for table in "${workflow_critical_tables[@]}"; do
    [[ -z "${source_counts[$table]+x}" ]] || die "Manifest v2 不允许工作流 v3 计数字段: table=$table"
  done
fi
[[ "$source_inventory_sha256" =~ ^[0-9a-f]{64}$ ]] || die 'Manifest source_inventory_sha256 格式错误'
[[ "$created_at" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || die 'Manifest created_at 格式错误'
[[ "$dump_format" == 'postgresql-custom' ]] || die "不支持的 dump format: $dump_format"
[[ "$encryption" == 'none' || "$encryption" == 'age' ]] || die "不支持的加密类型: $encryption"

actual_size="$(file_size "$artifact")"
actual_sha256="$(sha256_file "$artifact")"
[[ "$actual_size" == "$expected_size" ]] || die "归档大小不匹配: expected=$expected_size actual=$actual_size"
[[ "$actual_sha256" == "$expected_sha256" ]] || die '归档 sha256 不匹配'

plain_archive="$artifact"
decrypted_temp=''
cleanup() {
  [[ -z "$decrypted_temp" ]] || rm -f "$decrypted_temp"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

if [[ "$encryption" == 'age' ]]; then
  [[ -n "$identity" && -r "$identity" ]] || die 'age 归档必须通过 --identity 或 BACKUP_AGE_IDENTITY 提供可读私钥'
  require_command age
  decrypted_temp="$(mktemp "$(dirname "$artifact")/.verify.$$.XXXXXX")"
  run_timed age --decrypt --identity "$identity" "$artifact" > "$decrypted_temp"
  plain_archive="$decrypted_temp"
fi

actual_plaintext_size="$(file_size "$plain_archive")"
actual_plaintext_sha256="$(sha256_file "$plain_archive")"
[[ "$actual_plaintext_size" == "$expected_plaintext_size" ]] || die '解密后归档大小不匹配'
[[ "$actual_plaintext_sha256" == "$expected_plaintext_sha256" ]] || die '解密后归档 sha256 不匹配'

DATABASE_URL="${DATABASE_URL:-}"
POSTGRES_CONTAINER="${POSTGRES_CONTAINER:-}"
POSTGRES_SERVICE="${POSTGRES_SERVICE:-postgres}"
if command -v pg_restore >/dev/null 2>&1; then
  run_timed pg_restore --list "$plain_archive" >/dev/null
elif [[ -n "$POSTGRES_CONTAINER" ]]; then
  require_command docker
  run_timed docker inspect "$POSTGRES_CONTAINER" >/dev/null 2>&1 || \
    die "PostgreSQL 容器不存在或检查超时: $POSTGRES_CONTAINER"
  run_timed docker exec -i "$POSTGRES_CONTAINER" pg_restore --list < "$plain_archive" >/dev/null
else
  require_command docker
  run_timed docker compose version >/dev/null 2>&1 || die 'docker compose 不可用或检查超时'
  run_timed docker compose exec -T "$POSTGRES_SERVICE" pg_restore --list < "$plain_archive" >/dev/null
fi

printf 'BACKUP_VERIFIED=%s\n' "$artifact"
printf '备份验证通过: sha256、大小、Manifest 与 PostgreSQL custom archive 均有效\n'
