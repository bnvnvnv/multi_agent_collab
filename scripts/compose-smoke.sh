#!/usr/bin/env bash
set -Eeuo pipefail

umask 077

die() {
  printf 'compose-smoke: %s\n' "$*" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "缺少命令: $1"
}

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "${script_dir}/.." && pwd)"
compose_file="${repo_root}/docker-compose.yml"

require_command docker
require_command curl
require_command openssl
docker compose version >/dev/null 2>&1 || die 'docker compose 不可用'

find_available_port() {
  local port=''
  local attempt=''
  for attempt in {1..40}; do
    port=$((20000 + (RANDOM * 32768 + RANDOM) % 25000))
    if ! (exec 9<>"/dev/tcp/127.0.0.1/${port}") 2>/dev/null; then
      printf '%s' "$port"
      return
    fi
  done
  die '无法找到可用的本地前端端口'
}

temp_dir=''
env_file=''
cookie_jar=''
started='false'
compose=()

cleanup() {
  local status=$?
  trap - EXIT
  set +e
  if ((${#compose[@]})); then
    if [[ "$status" -ne 0 && "$started" == 'true' ]]; then
      printf 'compose-smoke: 失败时容器状态与末尾日志\n' >&2
      "${compose[@]}" ps >&2
      "${compose[@]}" logs --no-color --tail=120 postgres backend frontend >&2
    fi
    "${compose[@]}" down -v --remove-orphans --rmi local >/dev/null 2>&1
  fi
  [[ -z "$temp_dir" ]] || rm -rf -- "$temp_dir"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

temp_dir="$(mktemp -d "${TMPDIR:-/tmp}/macs-compose-smoke.XXXXXX")"
env_file="${temp_dir}/compose.env"
cookie_jar="${temp_dir}/cookies.txt"
project="macs_smoke_$(date -u +%Y%m%d%H%M%S)_$$_${RANDOM}"
frontend_port="${SMOKE_FRONTEND_PORT:-$(find_available_port)}"
[[ "$frontend_port" =~ ^[0-9]+$ ]] && ((frontend_port >= 1024 && frontend_port <= 65535)) \
  || die 'SMOKE_FRONTEND_PORT 必须是 1024-65535 的整数'
origin="http://127.0.0.1:${frontend_port}"

printf '%s\n' \
  "FRONTEND_PORT=${frontend_port}" \
  "PUBLIC_ORIGIN=${origin}" \
  'SESSION_COOKIE_SECURE=false' \
  'ALLOW_PUBLIC_ACCOUNT_REGISTRATION=false' \
  'SEED=false' > "$env_file"
"${script_dir}/init-compose-env.sh" "$env_file" >/dev/null

compose=(docker compose --project-name "$project" --env-file "$env_file" -f "$compose_file")

read_env_value() {
  local key="$1"
  awk -v wanted="$key" '
    index($0, wanted "=") == 1 { value = substr($0, length(wanted) + 2); found = 1 }
    END { if (!found) exit 1; print value }
  ' "$env_file"
}

request() {
  curl --silent --show-error --connect-timeout 5 --max-time 30 "$@"
}

assert_status() {
  local expected="$1"
  local actual="$2"
  local step="$3"
  [[ "$actual" == "$expected" ]] || die "${step} 返回 HTTP ${actual}，预期 ${expected}"
}

printf 'compose-smoke: 构建镜像并从空卷启动（project=%s, origin=%s）\n' "$project" "$origin"
started='true'
"${compose[@]}" up --build -d --wait --wait-timeout 240

frontend_health_body="${temp_dir}/frontend-health.txt"
frontend_health_status="$(request -o "$frontend_health_body" -w '%{http_code}' "${origin}/healthz")"
assert_status 200 "$frontend_health_status" '宿主前端健康检查'
grep -Eq '^ok$' "$frontend_health_body" || die '宿主前端 /healthz 响应内容不正确'

api_health_body="${temp_dir}/api-health.json"
api_health_status="$(request \
  -o "$api_health_body" -w '%{http_code}' -H "Origin: ${origin}" \
  "${origin}/api/v1/health")"
assert_status 200 "$api_health_status" '宿主同源 API 健康检查'
"${compose[@]}" exec -T backend node -e '
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { input += chunk; });
  process.stdin.on("end", () => {
    const body = JSON.parse(input);
    if (body?.status !== "ok" || body?.checks?.database !== "ok") process.exit(2);
  });
' < "$api_health_body" || die '宿主 /api/v1/health 未报告数据库就绪'

bootstrap_token="$(read_env_value BOOTSTRAP_TOKEN)"
register_headers="${temp_dir}/register.headers"
register_body="${temp_dir}/register.json"
register_status="$(request \
  -D "$register_headers" -o "$register_body" -w '%{http_code}' \
  -H 'Content-Type: application/json' \
  -H "Origin: ${origin}" \
  -H "X-Bootstrap-Token: ${bootstrap_token}" \
  -H "Idempotency-Key: smoke-register-$(openssl rand -hex 12)" \
  --data '{"displayName":"Compose Smoke"}' \
  "${origin}/api/v1/accounts")"
assert_status 201 "$register_status" '首次账户注册'

raw_key="$(
  "${compose[@]}" exec -T backend node -e '
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { input += chunk; });
    process.stdin.on("end", () => {
      const payload = JSON.parse(input);
      if (payload?.success !== true || payload.error !== null || typeof payload.requestId !== "string"
          || payload.requestId.length === 0) process.exit(2);
      const body = payload.data;
      if (!body?.account?.id || !body?.apiKey?.rawKey) process.exit(2);
      process.stdout.write(body.apiKey.rawKey);
    });
  ' < "$register_body"
)" || die '注册响应缺少 account.id 或 apiKey.rawKey'
[[ "$raw_key" == mac_* ]] || die '注册响应中的初始 API Key 格式不正确'

second_register_status="$(request \
  -o "${temp_dir}/second-register.json" -w '%{http_code}' \
  -H 'Content-Type: application/json' \
  -H "Origin: ${origin}" \
  -H "X-Bootstrap-Token: ${bootstrap_token}" \
  -H "Idempotency-Key: smoke-register-second-$(openssl rand -hex 12)" \
  --data '{"displayName":"Compose Smoke Second"}' \
  "${origin}/api/v1/accounts")"
assert_status 403 "$second_register_status" 'Bootstrap Token 二次注册阻断'

session_headers="${temp_dir}/session.headers"
session_body="${temp_dir}/session.json"
session_status="$(request \
  -D "$session_headers" -o "$session_body" -w '%{http_code}' -c "$cookie_jar" \
  -H 'Content-Type: application/json' \
  -H "Origin: ${origin}" \
  -H "Idempotency-Key: smoke-session-$(openssl rand -hex 12)" \
  --data "{\"apiKey\":\"${raw_key}\"}" \
  "${origin}/api/v1/sessions")"
assert_status 201 "$session_status" '浏览器会话创建'
"${compose[@]}" exec -T backend node -e '
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { input += chunk; });
  process.stdin.on("end", () => {
    const payload = JSON.parse(input);
    if (payload?.success !== true || payload.error !== null || typeof payload.requestId !== "string"
        || payload.requestId.length === 0 || payload.data?.account?.displayName !== "Compose Smoke"
        || typeof payload.data?.csrfToken !== "string") process.exit(2);
  });
' < "$session_body" || die '会话响应不符合统一 envelope 契约'
tr -d '\r' < "$session_headers" | grep -Eiq '^Set-Cookie: macs_session=' \
  || die '会话响应未设置 macs_session Cookie'
if tr -d '\r' < "$session_headers" | grep -Eiq '^Set-Cookie:.*;[[:space:]]*Secure([;[:space:]]|$)'; then
  die 'HTTP 部署错误地设置了 Secure Cookie'
fi

me_body="${temp_dir}/me.json"
me_status="$(request \
  -o "$me_body" -w '%{http_code}' -b "$cookie_jar" \
  -H "Origin: ${origin}" \
  "${origin}/api/v1/accounts/me")"
assert_status 200 "$me_status" 'Cookie 会话读取当前账户'
"${compose[@]}" exec -T backend node -e '
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => { input += chunk; });
  process.stdin.on("end", () => {
    const payload = JSON.parse(input);
    if (payload?.success !== true || payload.error !== null || typeof payload.requestId !== "string"
        || payload.requestId.length === 0) process.exit(2);
    const body = payload.data;
    if (body?.displayName !== "Compose Smoke") process.exit(2);
  });
' < "$me_body" || die '/accounts/me 响应不符合 envelope 或未返回刚创建的账户'

index_headers="${temp_dir}/index.headers"
index_body="${temp_dir}/index.html"
index_status="$(request -D "$index_headers" -o "$index_body" -w '%{http_code}' "${origin}/")"
assert_status 200 "$index_status" '前端首页'
tr -d '\r' < "$index_headers" | grep -Eiq '^Cache-Control:.*no-cache.*no-store' \
  || die '前端 index 未设置 no-cache/no-store'
if tr -d '\r' < "$index_headers" | grep -Eiq '^Strict-Transport-Security:'; then
  die 'HTTP 入口不应发送 Strict-Transport-Security'
fi
grep -Eq '<div[^>]+id="root"' "$index_body" || die '前端 index 缺少应用挂载节点'

https_headers="${temp_dir}/https-entry.headers"
https_status="$(request \
  -D "$https_headers" -o /dev/null -w '%{http_code}' \
  -H 'X-Forwarded-Proto: https' "${origin}/")"
assert_status 200 "$https_status" '模拟 HTTPS 入口首页'
tr -d '\r' < "$https_headers" \
  | grep -Eiq '^Strict-Transport-Security:[[:space:]]*max-age=31536000; includeSubDomains' \
  || die 'HTTPS 入口未发送 Strict-Transport-Security'

asset_path="$(grep -Eo '/assets/[^"[:space:]]+\.(js|css)' "$index_body" | head -n 1 || true)"
[[ -n "$asset_path" ]] || die '前端 index 未引用 hashed asset'
asset_headers="${temp_dir}/asset.headers"
asset_status="$(request -D "$asset_headers" -o /dev/null -w '%{http_code}' "${origin}${asset_path}")"
assert_status 200 "$asset_status" '前端 hashed asset'
tr -d '\r' < "$asset_headers" | grep -Eiq '^Cache-Control:.*max-age=31536000.*immutable' \
  || die 'hashed asset 未设置一年 immutable 缓存'

printf 'compose-smoke: PASS（空卷迁移、Bootstrap、Cookie Session、同源 API、前端缓存）\n'
