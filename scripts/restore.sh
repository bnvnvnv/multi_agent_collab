#!/usr/bin/env bash
# 恢复（灾难恢复 / 每月恢复演练）：把 backup.sh 产出的 dump 恢复到 compose 的 postgres。
# 注意：--clean 会先删除现有对象；恢复前先停 backend 避免写入竞争。
#
# 用法（在仓库根目录）：
#   docker compose stop backend
#   ./scripts/restore.sh backups/collab_20260707_030000.dump
#   docker compose start backend
set -euo pipefail

DUMP="${1:?用法: restore.sh <备份文件.dump>}"
[ -f "${DUMP}" ] || { echo "备份文件不存在: ${DUMP}" >&2; exit 1; }

docker compose exec -T postgres pg_restore -U collab -d collab --clean --if-exists < "${DUMP}"
echo "恢复完成: ${DUMP}（请重启 backend 并抽查关键数据）"
