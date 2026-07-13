# 备份与恢复

版本：v0.4
更新日期：2026-07-13

## 1. 责任边界

仓库内脚本负责 PostgreSQL 全量备份、归档校验、受控恢复和恢复演练。正式部署还必须由运行环境负责：

- PostgreSQL WAL 归档或等价增量备份；
- 外部对象存储中的测试附件与证据；
- `.env` 之外的密钥托管配置；
- OpenAPI、迁移文件和部署清单对应的 Git revision。

API Key 原文、Session Token 和一次性凭证不在备份范围内，因为服务端不持久化这些原文。

## 2. 全量备份

`scripts/backup.sh` 在 `REPEATABLE READ READ ONLY` 事务中导出 PostgreSQL snapshot，使用同一 snapshot
生成 custom archive 与 Manifest v3。Manifest 包含迁移 head、归档大小、明文/最终归档 SHA-256，以及以下
23 张关键表的一致性计数：

```text
accounts, api_keys, projects, requirements, features, design_docs, contracts, tasks,
changesets, test_runs, reviews, issues, timeline_events, audit_logs, event_outbox,
canvas_views, canvas_nodes, canvas_edges, schema_migrations, review_rounds, work_assignments,
workflow_stage_revisions, workflow_stage_revision_bases
```

校验、恢复和演练脚本继续接受历史 Manifest v2；v2 只校验其原有 19 张表，不能伪装为已覆盖六阶段工作流
事实。新备份一律生成 v3，恢复演练另外校验阶段 Revision、目标对象、评审轮次和前序批准基础链的一致性。

直接连接数据库：

```bash
DATABASE_URL=postgresql://... \
BACKUP_DIR=/var/backups/macs \
BACKUP_REQUIRE_ENCRYPTION=true \
BACKUP_AGE_RECIPIENT=age1... \
./scripts/backup.sh
```

Compose 部署可省略 `DATABASE_URL`，脚本默认使用 `postgres` 服务；也可通过
`POSTGRES_CONTAINER` 指定容器。正式环境应启用 age 加密，并可配置 `BACKUP_S3_URI`、
`BACKUP_S3_SSE` 与 `BACKUP_REQUIRE_UPLOAD=true` 使上传失败直接导致备份失败。

建议频率：

- 每日一次全量备份，`RETENTION_DAYS` 至少为 30；
- 正式团队部署启用每小时 WAL/增量归档；
- 高风险迁移或重要演示前额外执行一次全量备份。

## 3. 恢复前校验

任何恢复都必须先校验归档。Manifest 是完整备份的提交标记，缺失、重复字段、未知字段、文件名不符、
大小或任一 SHA-256 不符都会 fail closed。

```bash
./scripts/verify-backup.sh \
  --manifest /var/backups/macs/example.dump.age.manifest \
  --identity /run/secrets/backup-age-key \
  /var/backups/macs/example.dump.age
```

## 4. 恢复流程

1. 停止后端写入并记录待恢复归档、Manifest 和目标 Git revision。
2. 运行 `verify-backup.sh`。
3. 优先恢复到新数据库名并完成演练校验。
4. 恢复外部对象存储和部署密钥。
5. 启动与 Manifest migration head 对应的后端版本。
6. 检查 `/api/v1/readyz`、登录、项目查询、图谱和时间线。
7. 执行 API 与浏览器 smoke test 后再开放流量。

恢复到随机新库：

```bash
DATABASE_URL=postgresql://... ./scripts/restore.sh \
  --manifest backups/example.dump.manifest backups/example.dump
```

覆盖已有数据库必须传 `--confirm-destructive`。恢复到 live `collab` 同样必须显式确认；
`postgres`、`template0` 和 `template1` 永远禁止作为目标。失败恢复创建的临时库会自动清理。

## 5. 恢复演练

至少每月运行一次自动演练：

```bash
DATABASE_URL=postgresql://... ./scripts/restore-drill.sh \
  --manifest backups/example.dump.manifest backups/example.dump
```

演练会恢复到随机数据库，按 Manifest 版本验证 19 或 23 表计数和迁移 head，并检查：

- Requirement、Feature、Design、Contract、Task 当前版本均有对应不可变版本快照；
- API Key 仍绑定有效 Account；
- ChangeSet、TestRun 和 Canvas 节点/边没有跨项目关联；
- v3 中 WorkflowStageRevision、ReviewRound 和前序批准基础链没有孤立、跨对象或未批准引用；
- 临时演练数据库在成功或失败后均被删除。

仓库脚本自身的发布门禁使用非空隔离数据集，并覆盖篡改拒绝和危险恢复门禁：

```bash
POSTGRES_CONTAINER=mac-phase-pg BACKUP_TEST_DB_NAME=collab_test \
  ./scripts/test-backup-restore.sh
```
