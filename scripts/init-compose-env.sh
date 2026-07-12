#!/usr/bin/env bash
set -Eeuo pipefail

umask 077

die() {
  printf 'init-compose-env: %s\n' "$*" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "缺少命令: $1"
}

if (($# > 1)); then
  die '用法: init-compose-env.sh [ENV_FILE]'
fi

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "${script_dir}/.." && pwd)"
template="${repo_root}/.env.example"
target="${1:-${repo_root}/.env}"
target_dir="$(dirname "$target")"
target_name="$(basename "$target")"

require_command openssl
require_command awk
[[ -f "$template" ]] || die "模板不存在: $template"
[[ -d "$target_dir" ]] || die "目标目录不存在: $target_dir"
[[ ! -L "$target" ]] || die "拒绝覆盖符号链接: $target"
[[ ! -e "$target" || -f "$target" ]] || die "目标不是普通文件: $target"

working="$(mktemp "${target_dir}/.${target_name}.tmp.XXXXXX")"
replacement=''

cleanup() {
  [[ -z "$replacement" ]] || rm -f -- "$replacement"
  [[ -z "$working" ]] || rm -f -- "$working"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

if [[ -f "$target" ]]; then
  cp -- "$target" "$working"
else
  cp -- "$template" "$working"
fi
chmod 600 "$working"

read_value() {
  local key="$1"
  awk -v wanted="$key" '
    index($0, wanted "=") == 1 {
      found = 1
      value = substr($0, length(wanted) + 2)
    }
    END {
      if (!found) exit 1
      print value
    }
  ' "$working"
}

is_placeholder() {
  local value="$1"
  if [[ "$value" == \"*\" && "$value" == *\" ]]; then
    value="${value:1:${#value}-2}"
  elif [[ "$value" == \'*\' && "$value" == *\' ]]; then
    value="${value:1:${#value}-2}"
  fi
  [[ -z "$value" || "$value" == replace-with-* || "$value" == changeme || "$value" == change-me \
    || "$value" == CHANGEME || "$value" == CHANGE_ME || "$value" == YOUR_* \
    || "$value" == your-* || "$value" == \<*\> ]]
}

set_value() {
  local key="$1"
  local value="$2"
  replacement="$(mktemp "${target_dir}/.${target_name}.replace.XXXXXX")"
  awk -v wanted="$key" -v replacement_value="$value" '
    index($0, wanted "=") == 1 {
      if (!written) print wanted "=" replacement_value
      written = 1
      next
    }
    { print }
    END {
      if (!written) print wanted "=" replacement_value
    }
  ' "$working" > "$replacement"
  chmod 600 "$replacement"
  mv -f -- "$replacement" "$working"
  replacement=''
}

ensure_value() {
  local key="$1"
  local value="$2"
  local current=''
  if current="$(read_value "$key")" && ! is_placeholder "$current"; then
    return
  fi
  set_value "$key" "$value"
}

ensure_secret() {
  local key="$1"
  local byte_count="$2"
  local current=''
  if current="$(read_value "$key")" && ! is_placeholder "$current"; then
    return
  fi
  set_value "$key" "$(openssl rand -hex "$byte_count")"
}

ensure_value FRONTEND_PORT 5173
frontend_port="$(read_value FRONTEND_PORT)"
ensure_value PUBLIC_ORIGIN "http://localhost:${frontend_port}"
ensure_value SESSION_COOKIE_SECURE false
ensure_value ALLOW_PUBLIC_ACCOUNT_REGISTRATION false
ensure_value SEED false
ensure_secret POSTGRES_PASSWORD 24
ensure_secret BOOTSTRAP_TOKEN 32
ensure_secret IDEMPOTENCY_ENCRYPTION_KEY 32
ensure_secret RATE_LIMIT_HMAC_KEY 32
if [[ "$(read_value RATE_LIMIT_HMAC_KEY)" == "$(read_value IDEMPOTENCY_ENCRYPTION_KEY)" ]]; then
  set_value RATE_LIMIT_HMAC_KEY "$(openssl rand -hex 32)"
fi
ensure_value RATE_LIMIT_REGISTRATION_LIMIT 5
ensure_value RATE_LIMIT_REGISTRATION_WINDOW_SECONDS 3600
ensure_value RATE_LIMIT_LOGIN_FAILURE_LIMIT 20
ensure_value RATE_LIMIT_LOGIN_FAILURE_WINDOW_SECONDS 60
ensure_value RATE_LIMIT_READ_LIMIT 600
ensure_value RATE_LIMIT_READ_WINDOW_SECONDS 60
ensure_value RATE_LIMIT_WRITE_LIMIT 120
ensure_value RATE_LIMIT_WRITE_WINDOW_SECONDS 60
ensure_value RATE_LIMIT_CLEANUP_INTERVAL_MS 60000
ensure_value RATE_LIMIT_CLEANUP_BATCH_SIZE 1000
ensure_value RATE_LIMIT_CLEANUP_RETENTION_SECONDS 300

chmod 600 "$working"
mv -f -- "$working" "$target"
working=''
chmod 600 "$target"

printf '已初始化 Compose 环境文件（权限 0600）: %s\n' "$target"
