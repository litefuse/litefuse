# Chronicle → DeepTrack 整实例迁移手册

源入口为 `http://chronicle.infra.ailab.ai/litefuse/`，目标入口为 `https://deeptrack.pjlab.org.cn`。目标可用空库，源站可以安排停写。保留组织、用户、项目 ID、API Key 和截至切点已接收的历史数据。本文命令在迁移机以 Bash、从仓库根目录执行。先用演练资源完成一遍，再换全新的正式目标和证据目录重复执行。

## 1. 填写工单，准备演练

| 记录项 | 现场填写和检查 |
| --- | --- |
| 执行人与窗口 | 登记网关、应用、DBA、对象存储负责人，维护起止时间、允许的最长停写时间、回退最晚决策时间。按演练实测的排空耗时 + 三条存储迁移路径的最长耗时 + 验收、切流耗时 + 回退余量排期。 |
| 版本与库存 | 保存两端 Web/Worker 镜像 digest、编译路径、PG/Doris/Redis 版本、PG 库大小与扩展、Doris 表名/占用/DDL/分区和物化视图、S3 各桶前缀和大小。登记 S3 生命周期、版本、签名端点、加密及解密权限。记录项目保留天数，避免演练或迁移时 TTL 删除待对账分区。 |
| 权限和容量 | 分别准备 libpq 服务名和受保护的 pgpass、Doris mysql 客户端配置文件、源只读和目标读写的 rclone remote、Redis/队列监控。预建空目标、备份空间、目标应用角色及扩展依赖，实测迁移机到两端以及 Doris 节点到快照仓库的连通性。隔离网络走中转，校验 PG 文件、完整 Doris 快照目录和 S3 清单。 |
| 上游与应用 | 列出 UI、SDK、Collector、网关、调度器、持有预签名地址的上传方。连续上报的业务验证持久缓冲容量和重试时间。记录旧站的三项密钥引用，沿用 SALT、ENCRYPTION_KEY、NEXTAUTH_SECRET，新服务使用自己的存储凭据。新域名使用根路径构建镜像、新 NEXTAUTH_URL 和 SSO 回调。 |
| 演练隔离 | 使用独立 PG/Doris 库、Redis、桶和专用入口。阻断演练环境对生产 Webhook、邮件、评测和外部集成的副作用。用协调一致的源备份或安排演练停写；如果只能在线预演，相互独立的快照只能验证恢复流程，不能作为切点对账结果。 |

在源 Doris 运行 `SHOW TABLES;`、`SHOW DATA;`，对代表项目执行 `SHOW CREATE TABLE` 并与目标镜像的模板核对。直接恢复路线要求历史数据可由目标镜像读取。若发现旧共享表、`events_full*` 或 ClickHouse，盘清哪些表有历史行，先在隔离库按实际字段和项目 ID 转换一个项目，验证父子 span、评分、输入输出、费用和聚合，再全量回填并测时。结构未确认前保留源端，暂停正式排期。[当前表路由](../packages/shared/src/server/doris/tableRouting.ts)

为本轮记录归档校验和、开始/结束时间、目标标识、样本 ID 和差异处置。每轮创建新的私有目录。以下示例服务名和路径需指向工单登记的源和目标。

```bash
set -euo pipefail
umask 077
# 在各迁移终端使用同一轮工单的目录；下面只在创建本轮目录时运行一次
: "${MIGRATION_ARCHIVE_ROOT:?请设置容量足够的持久私有归档目录}"
EVIDENCE=$(mktemp -d "$MIGRATION_ARCHIVE_ROOT/litefuse-migration.XXXXXXXX")
PG_SRC='service=litefuse_old'
PG_DST='service=deeptrack_new'
DORIS_SRC_CNF=/secure/chronicle.cnf
DORIS_DST_CNF=/secure/deeptrack.cnf
DORIS_SRC_DB=old_db
DORIS_DST_DB=new_db
```

## 2. S3 预拷贝，旧站排空并登记 T0

1. 在工单写下每个源桶/前缀和目标位置的一对一映射。外部部署默认有 `events/`、`media/`、`exports/`，把其他启用的历史桶和前缀一并列入。优先保留完整 object key。提前配置目标桶策略、加密、CORS 和公网签名端点。需保留对象历史版本或删除标记时，先验证存储服务的版本级迁移；普通 rclone copy 搬运当前对象。
2. 对每条映射执行下方 copy。到维护窗口，网关封住旧应用写入，上游暂停或缓冲，停掉生产新任务的调度器。等待在途请求和已签发上传结束。旧 Worker、OTel grouper 和消费依赖继续运行。
3. 用旧站已授权的管理入口 `GET /litefuse/api/admin/bullmq` 或现有 BullMQ 监控保存各队列及分片计数。核对 wait、active、delayed、prioritized、paused、waiting-children、failed、死信；计数缺失或采集失败须补查。再检查每个 OTel lane 的 pending_depth、staging_count、quarantine_depth 和进程的 loads_active、loads_pending，以及 Doris 入库任务。对照 [Worker 指标](../worker/src/features/otelGrouper/index.ts)。
4. 等可执行工作归零。按任务 ID、文件 key 和原因登记历史失败、隔离项和未来任务。可重试项先在源站处理，未来一次性任务验证新站接续且只执行一次。连续观察至少覆盖一个实际分组/重试周期；监控缺样不等于零。
5. 仅在所有写入端静止后停止旧 Web、Worker，暂停会修改本次对账范围的清理任务，确认数据库无在途写入。记录 UTC T0，保存最终队列证据及源 Redis 托管快照或已完成的持久化备份。若还有无法解释的任务，恢复源端处理后重新确定 T0。源 Redis 保留可回退，新站使用空专用 Redis，设置 `maxmemory-policy=noeviction`。

```bash
# 每组映射各执行一次；示例仅为媒体
OBJECT_SRC=old:old-bucket/media/
OBJECT_DST=new:new-bucket/media/
rclone copy "$OBJECT_SRC" "$OBJECT_DST"
date -u '+%Y-%m-%dT%H:%M:%SZ' # 仅在步骤 5 完成时将实际 T0 记入工单
```

## 3. 在同一停写点并行恢复三类存储

### PostgreSQL

通过源和目标连接分别运行 `SELECT current_database(), current_user, inet_server_addr(), current_schema();`，与工单匹配。目标使用刚创建的专用空库，预检业务表清单为空。下面的对账脚本要求 search_path 首个有效 schema 为 Litefuse schema。使用兼容版本的 PG 客户端，通过直连地址工作。

```bash
pg_dump --dbname="$PG_SRC" --format=custom --file="$EVIDENCE/final.dump"
pg_restore --list "$EVIDENCE/final.dump" > "$EVIDENCE/final.contents"
(cd "$EVIDENCE" && shasum -a 256 final.dump > final.sha256)
# 跨网时传输 dump 和校验文件；在接收端的证据目录校验后再恢复
(cd "$EVIDENCE" && shasum -a 256 -c final.sha256)
# 项目表已存在时直接中止，避免连错源库或重用已恢复的目标
test "$(psql -XqAt --dbname="$PG_DST" -v ON_ERROR_STOP=1 \
  -c "SELECT to_regclass('projects') IS NULL")" = t
pg_restore --dbname="$PG_DST" --no-owner --no-acl --exit-on-error \
  --single-transaction "$EVIDENCE/final.dump"
```

以目标对象所有者执行恢复，按目标运行角色补齐 schema、表和序列授权。检查扩展和迁移记录。目标应用关闭时，分别使用源、目标服务运行下方只读对账。位置相同的表应在相同业务 schema 中。[PG 恢复参考](https://www.postgresql.org/docs/current/app-pgrestore.html)

```bash
pg_counts() {
  psql -XqAt -F $'\t' -v ON_ERROR_STOP=1 --dbname="$1" \
    -f scripts/migration/postgres-counts.sql
}
pg_counts "$PG_SRC" > "$EVIDENCE/pg.source.tsv"
pg_counts "$PG_DST" > "$EVIDENCE/pg.target.tsv"
diff -u "$EVIDENCE/pg.source.tsv" "$EVIDENCE/pg.target.tsv"
```

### Doris

在源端配置可写的专用快照 repository，目标端以只读方式注册同名 repository 并指向同一备份目录。若经过中转，复制完整仓库数据和元数据，目标先用 SHOW SNAPSHOT 确认标签和时间戳可见。每次演练/正式备份使用新标签；目标 SHOW TABLES 应为空。按实际版本、集群模式、副本数使用演练成功的 SQL。

```sql
-- 源端
BACKUP SNAPSHOT old_db.litefuse_final_001 TO migration_repo;
SHOW BACKUP FROM old_db;

-- 源端当前标签 FINISHED 后，在目标端执行
SHOW SNAPSHOT ON migration_repo;
RESTORE SNAPSHOT new_db.litefuse_final_001 FROM migration_repo
PROPERTIES (
  "backup_timestamp" = "<目标端查到的快照时间戳>",
  "replication_num" = "<目标可用副本数>"
);
SHOW RESTORE FROM new_db;
```

检查本轮任务最终状态为 FINISHED。失败时保存错误和状态，在新的空目标重试。盘点同步物化视图索引、项目分区范围、动态分区开关、TTL、schema_migrations 和源库非 OLAP 对象。快照支持的对象取决于版本；将未包含的视图或其他对象按源 DDL 重建并验收。将 PG 的 doris_project_table_split 记录与实际分表、物化视图对应起来。[Doris 备份说明](https://doris.apache.org/docs/4.x/sql-manual/sql-statements/data-modification/backup-and-restore/BACKUP/) · [恢复说明](https://doris.apache.org/docs/4.x/sql-manual/sql-statements/data-modification/backup-and-restore/RESTORE/)

```bash
bash scripts/migration/doris-counts.sh "$DORIS_SRC_CNF" "$DORIS_SRC_DB" > "$EVIDENCE/doris.source.tsv"
bash scripts/migration/doris-counts.sh "$DORIS_DST_CNF" "$DORIS_DST_DB" > "$EVIDENCE/doris.target.tsv"
diff -u "$EVIDENCE/doris.source.tsv" "$EVIDENCE/doris.target.tsv"
```

工具枚举表名，对 spans、traces_scalar 项目分表及 scores、dataset_run_items_rmt 计算每日物理行数、最早/最晚时间。盘点发现的其他业务表另查行数和关键记录。旧版表需要按映射后的相同语义对账。大项目全历史聚合会扫描保留分区，把耗时计入演练。任一查询失败时整份报告作废。

### S3 尾差与桶引用

每组映射再次执行 copy，然后保存对象数、字节数和逐 key 检查报告。为每个前缀使用独立的证据文件名。源站已删除而目标仍存在的对象须逐项核对并处理；全量校验通过后才进入应用验收。

```bash
rclone copy "$OBJECT_SRC" "$OBJECT_DST"
rclone size --json "$OBJECT_SRC" > "$EVIDENCE/media.source.size.json"
rclone size --json "$OBJECT_DST" > "$EVIDENCE/media.target.size.json"
rclone check "$OBJECT_SRC" "$OBJECT_DST" --combined "$EVIDENCE/media.check"
```

对无法比较校验和的对象，使用 `rclone check --download` 做内容比对；演练测定读取成本和耗时。对加密对象用目标应用角色实际下载。源和目标桶名有变化时，先在目标 PG 执行 `SELECT bucket_name, count(*) FROM media GROUP BY bucket_name;`。对于已确认一对一且完整保留 key 的映射，用 psql 变量 old_bucket、new_bucket 在事务内执行下例。多前缀拆分或 key 改名时，使用逐前缀映射并同时处理 bucket_path。整批完成后按源记录、映射和目标清单核对，避免串联重命名。

```sql
BEGIN;
UPDATE media SET bucket_name = :'new_bucket' WHERE bucket_name = :'old_bucket';
SELECT bucket_name, count(*) FROM media GROUP BY bucket_name;
-- 核对 UPDATE 行数及分组；符合清单执行 COMMIT，有差异执行 ROLLBACK
```

检查 Doris 事件/文件日志中的桶引用、历史导出的 URL、PG 对象存储集成配置。外部客户自有桶按原用途保留。用新端点生成签名读取历史对象；旧域名签名链接必要时重新签发。参见[媒体读取代码](../web/src/server/api/routers/media.ts)、[对象复制](https://rclone.org/commands/rclone_copy/)和[内容校验](https://rclone.org/commands/rclone_check/)。

## 4. 启动、验收、切流

先收齐 T0 报告，使 DeepTrack 的生产入口保持关闭。按实际编排先启 Web，检查 PG/Doris 自动迁移成功和 Web 健康，再启 Worker，检查 Worker 健康。[部署命令和健康地址](deploy-external-compose.zh-CN.md)

| 验收 | 证据和通过条件 |
| --- | --- |
| PG 与身份 | 启动前全表行数、项目和组织归属一致。抽查成员权限、API Key ID、Prompt 版本、数据集和媒体关联。原用户通过新域名重新登录；旧项目 API Key 可鉴权，一项依赖旧加密凭据的功能成功。 |
| Doris | 每项目每天的 trace/span/score 行数、首尾时间和历史分区符合 T0 基线。分别从最老、最新和最大项目选择已知 trace ID，通过新站核对调用树、输入输出、token、费用、评分和实验条目。 |
| S3 | 当前对象清单无遗漏，差异已处置；在浏览器打开历史附件、下载有效导出，并完成新文件上传、读取。 |
| Redis/Worker | 已登记的周期任务正确注册，未来任务仅执行一次。用原项目密钥和测试 SDK/Collector 向新端写入唯一命名的 trace。在原项目查到完整调用，核对 Worker、S3、Doris 落点和队列回落，无新增隔离、失败、持续重试。 |
| 网关 | 验证根路径、静态资源、SSO 以及 SDK/OTel POST。如保留旧地址，网关剥离 /litefuse 前缀后反代至新站，测试请求体、认证头和响应。 |

所有差异有记录并验收通过后开放新站，切换客户端或旧网关，释放上游缓冲。生产只向 DeepTrack 写入。观察至缓冲清空并通过首个正常高峰，比较写入量、错误率、积压和附件访问。填写实际切流时间、负责人和观察结论。

## 5. 回退

- **生产放流前**：对账失败、密钥失效或任务不能排空时，停目标消费者和入口，恢复源 Web、Worker、调度及路由，将缓冲交回源端。登记演练或冒烟写入，以便下轮使用空目标重试。
- **生产放流后**：优先在新站修复。如需回退，先恢复上游缓冲、冻结新站写入、排空并记录 T1。按 T0 至 T1 的变更记录和备份核对新增、修改、删除、S3 key、未完成任务和外部副作用。PG 更新、Doris 行和 S3 对象按稳定 ID/key 对账并回补；验证无漏写或重复执行后才把流量切回。无法证明增量完整时保留新端并继续修复。
- **留存**：旧环境、PG 归档、Doris 快照、Redis 备份及 S3 清单保留至业务负责人确认回退期结束。工单记录最终对账、切换及回退决策所依据的证据。
