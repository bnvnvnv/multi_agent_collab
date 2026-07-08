# 运维脚本

| 脚本 | 用途 |
|---|---|
| `backup.sh` | 对 compose 的 postgres 做 `pg_dump`（custom 格式）并按天数轮转，配 cron 实现每日备份 |
| `restore.sh` | 从备份文件 `pg_restore`（先停 backend），用于灾难恢复与每月恢复演练 |

对应规格：`docs/spec/08_operations/03_BACKUP_AND_RECOVERY.md`（每日全量、保留 30 天、每月演练）。
环境变量：`BACKUP_DIR`（默认 `./backups`）、`RETENTION_DAYS`（默认 30）。
