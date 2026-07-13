# 运维脚本

| 脚本 | 用途 |
|---|---|
| `init-compose-env.sh` | 从 `.env.example` 初始化 Compose 环境，按需生成秘密并强制文件权限为 `0600`；除检测到限流/幂等密钥复用外，重复运行不会轮换已有秘密 |
| `compose-smoke.sh` | 使用唯一 Compose project 和空数据卷构建启动，验证 Bootstrap、Cookie Session、同源 API 与前端缓存策略，结束后自动清理 |
| `backup.sh` | 从 PostgreSQL 一致性快照生成 custom archive 和 Manifest，支持 age 加密、S3 上传与保留期清理 |
| `verify-backup.sh` | 在恢复前校验 Manifest、归档文件名、大小、双层 SHA-256 和 custom archive 结构 |
| `restore.sh` | 恢复到新数据库；覆盖已有库或 live `collab` 必须显式通过危险操作门禁 |
| `restore-drill.sh` | 恢复到随机临时库；Manifest v3 校验 23 张关键表和六阶段事实链，历史 v2 按原 19 表兼容恢复，完成后自动清理 |
| `test-backup-restore.sh` | 创建非空隔离数据集，执行备份、恢复、篡改拒绝、危险恢复门禁和临时库清理的完整演练 |
| `check-docs-metadata.mjs` | 确定性校验或生成文档包 manifest 与 SHA-256 清单，并覆盖仓库根 `AGENTS.md` 单一真源 |

对应规格：`docs/spec/08_operations/03_BACKUP_AND_RECOVERY.md`（每日全量、保留 30 天、每月演练）。
常用环境变量：`DATABASE_URL`，或 `POSTGRES_CONTAINER` / `POSTGRES_SERVICE`；
`BACKUP_DIR`（默认 `./backups`）、`RETENTION_DAYS`（默认 30）。

首次启动与空卷验收：

```bash
./scripts/init-compose-env.sh
docker compose up -d --build
./scripts/compose-smoke.sh
```

`compose-smoke.sh` 可用 `SMOKE_FRONTEND_PORT` 指定独立宿主端口；未指定时自动选择。

文档元数据校验与更新：

```bash
npm run check:docs
npm run check:docs -- --write
```

备份与恢复演练：

```bash
DATABASE_URL=postgresql://... ./scripts/backup.sh
./scripts/verify-backup.sh --manifest backups/example.dump.manifest backups/example.dump
DATABASE_URL=postgresql://... ./scripts/restore-drill.sh \
  --manifest backups/example.dump.manifest backups/example.dump

# 对干净、已完成 migrate + seed 的专用基线执行自动化灾备验收；
# 不要复用可能被单元测试故意留在中间状态的 collab_test。
POSTGRES_CONTAINER=mac-phase-pg BACKUP_TEST_DB_NAME=collab_backup_fixture \
  ./scripts/test-backup-restore.sh
```
