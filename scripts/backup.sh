#!/usr/bin/env bash
# 每日备份（对应 docs/spec/08_operations/03_BACKUP_AND_RECOVERY.md 的最小落地）：
# 对 docker compose 的 postgres 服务做 pg_dump（custom 格式，支持选择性恢复），
# 落盘到 BACKUP_DIR 并按 RETENTION_DAYS 轮转。
#
# 用法（在仓库根目录）：
#   ./scripts/backup.sh
# 建议 cron：
#   0 3 * * * cd /path/to/multi_agent_collab_system && ./scripts/backup.sh >> backups/backup.log 2>&1
set -euo pipefail

BACKUP_DIR="${BACKUP_DIR:-./backups}"
RETENTION_DAYS="${RETENTION_DAYS:-30}"
STAMP="$(date +%Y%m%d_%H%M%S)"
TARGET="${BACKUP_DIR}/collab_${STAMP}.dump"

mkdir -p "${BACKUP_DIR}"
docker compose exec -T postgres pg_dump -U collab -d collab --format=custom > "${TARGET}"

# 轮转：删除超期备份
find "${BACKUP_DIR}" -name 'collab_*.dump' -mtime +"${RETENTION_DAYS}" -delete

echo "备份完成: ${TARGET} ($(du -h "${TARGET}" | cut -f1))"
