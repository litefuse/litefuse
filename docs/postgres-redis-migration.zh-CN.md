# Litefuse PostgreSQL 与 Redis 备份、恢复和迁移

## 先选方案

| 客户场景                         | PostgreSQL                                     | Redis                                                  |
| -------------------------------- | ---------------------------------------------- | ------------------------------------------------------ |
| 新环境为空，允许维护窗口         | 首选停写后整库导出、恢复                       | 排空任务，留快照，新站用空实例                         |
| 新环境为空，全量导入超出停写窗口 | 提前复制存量并持续同步增删改，最后短暂停写追平 | 优先排空。确需保留队列状态时，演练整实例复制和单端接管 |
| 新环境已有独立业务数据           | 先把旧库恢复到隔离库，单独设计合并             | 保留新站队列，按业务清单补任务                         |
| 故障恢复                         | 恢复最近合格备份，或恢复到指定时间点           | 隔离恢复快照，先核对任务与实际落库结果，再决定重放范围 |

**先确认目标是否为空、允许停写多久、两端版本和部署方式、库大小与网络带宽。** 演练计时包含排空、传输、恢复、对账和切流。PG 增量只能缩短 PG 这部分耗时。整站搬迁还要迁移 Doris 中的历史 trace、span、评分和 S3 中的事件及附件。若沿用原 Doris、S3，核对访问权限和引用即可，演练环境须隔离。

目标已有业务时，先备份两端，在副本中按组织和项目梳理用户、成员、主外键、API Key、加密凭据、Doris 分表及对象路径冲突。确定 ID 映射、更新与删除规则、密钥转换和重复导入策略后再合并。两套站点使用不同密钥时，直接替换新站密钥会影响现有客户。下文整库步骤仅适用于独立空目标。

## 1. 日常备份与恢复准备

- 和客户约定最多可丢失的数据时长（RPO）、恢复服务时限（RTO）和保留期。备份加密、异地保存、限制访问，单独保管应用密钥。定期在隔离环境实际恢复并记录耗时。
- **PG** 可定期执行第 3 节的导出。需要按时间点恢复时，另启用托管 PITR 或物理基础备份与连续 WAL 归档，监控归档连续性。故障时先恢复到独立实例的目标时刻，再确认是否切换或导出所需数据库。逻辑 dump 不能作为 WAL 回放的起点。[PG 时间点恢复](https://www.postgresql.org/docs/17/continuous-archiving.html)
- **Redis** 定期异地保存 RDB 或托管快照，根据容许丢失的写入量配置 AOF 和刷盘策略。Redis 7 使用多文件 AOF 时应一致备份整个 AOF 目录，含清单、基础文件和增量文件，避开重写。主从会同步误删，须另留历史备份。[Redis 持久化](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/)
- **恢复演练** 禁止演练 Worker 连接生产队列或触发真实 Webhook、邮件和评测。记录各存储的实际恢复时点，检查时间差内的队列任务、文件和已写入记录，缺失或重复的任务逐项核实后再恢复消费。

## 2. 搬迁前准备和统一停写点 T0

示例使用 PG 17、Redis 7 单机、专用数据库和 `public` schema。托管服务先确认支持的导入格式、复制权限和网络限制。保留旧站的 `SALT`、`ENCRYPTION_KEY`、`NEXTAUTH_SECRET`。新 Web 首次启动会执行迁移，恢复和初步对账期间关闭新 Web 与 Worker。优先同版本搬迁，升级另行演练。

PG 使用直连地址、受保护的 libpq 服务配置和密码文件。下列 Bash 命令从仓库根目录执行，变量在同一终端沿用。每轮创建独立目录。用目标对象所有者连接新库，提前准备角色和扩展依赖。

```bash
set -euo pipefail
umask 077
: "${BACKUP_ROOT:?请指定受保护的持久备份目录}"
D=$(mktemp -d "$BACKUP_ROOT/litefuse.XXXXXXXX")
SRC='service=litefuse_old'
DST='service=litefuse_new'
for db in "$SRC" "$DST"; do
  psql -X --dbname="$db" -v ON_ERROR_STOP=1 \
    -c 'SELECT inet_server_addr(), inet_server_port(), current_database(), current_user, current_schema(), version();'
done
```

核对实例身份，确认源和目标不同，目标为本轮新建空库。**全量方案先执行以下停写步骤。增量方案先做第 4 节的在线同步，初始复制完成后再回来停写。**

1. 提前复制 S3 存量。暂停上游写入或持久缓冲，关闭旧站写入口和任务生产，等待在途上传结束。保持旧 Worker、OTel 分组及入库服务运行。
2. 检查每个 BullMQ 队列及分片的等待、活跃、优先、暂停、等待子任务、延迟和失败任务。核对各 OTel 分片的 `pending_depth`、`staging_count`、`quarantine_depth`，以及 `loads_active`、`loads_pending` 和 Doris 在途写入。指标缺失不能按零处理。
3. 可执行任务排空，至少观察一个实际分组或重试周期。登记失败、死信、隔离项和未来任务的 ID、文件 key 及处理人。无法解释的积压会阻止切换。若要用空 Redis，必须先确认未来一次性任务可重建，周期任务可重新注册。
4. 停旧 Web、Worker 和清理任务，确认无在途写事务，记录 UTC 时间 T0。保存第 5 节的 Redis 快照，按同一切点完成 PG、Doris 和 S3 尾差迁移。期间仅允许计划内的迁移操作。

## 3. 方案 A · PostgreSQL 全量恢复

停写后导出整库，包含 Prisma 迁移记录。仅做日常在线备份时可单独执行导出部分，快照之后的写入不会进入本次 dump。

```bash
pg_dump --dbname="$SRC" -Fc --no-publications --no-subscriptions -f "$D/final.dump"
pg_restore --list "$D/final.dump" > "$D/final.contents"
(cd "$D" && shasum -a 256 final.dump > final.sha256)
```

将归档和校验文件安全传至恢复端，核实文件来源和目标身份。下面的检查拒绝已有用户表的目标。恢复失败时排除原因，换新空库重试。

```bash
(cd "$D" && shasum -a 256 -c final.sha256)
test "$(psql -XqAt --dbname="$DST" -v ON_ERROR_STOP=1 -c \
  "SELECT NOT EXISTS (SELECT FROM pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema'))")" = t
pg_restore --dbname="$DST" --no-owner --no-acl --single-transaction \
  --exit-on-error "$D/final.dump"
```

按目标运行账号补齐 schema、表及序列权限，转第 6 节。大库如需并行恢复，单独演练并行模式与失败清理，`--jobs` 和 `--single-transaction` 不能同时使用。[pg_dump](https://www.postgresql.org/docs/17/app-pgdump.html) · [pg_restore](https://www.postgresql.org/docs/17/app-pgrestore.html)

## 4. 方案 B · PostgreSQL 在线全量加增量

### 在线准备

由 DBA 确认源端 `wal_level=logical`、复制槽、WAL 发送进程、目标复制工作进程和磁盘余量充足。确保目标数据库服务能通过受保护连接访问源端。只发布经确认属于本实例的表。以下假设全部业务表都在专用 `public` 中，使用一个订阅。冻结应用升级和 DDL，先检查非持久表、大对象、序列、物化视图和其他 schema，另行处理未覆盖对象。[复制配置](https://www.postgresql.org/docs/17/logical-replication-config.html) · [复制限制](https://www.postgresql.org/docs/17/logical-replication-restrictions.html)

**创建发布前在源库运行以下只读检查。** 没有复制标识的表一旦发布更新和删除，旧站对应写操作就可能报错。项目级联删除也会涉及 `media`。[复制标识要求](https://www.postgresql.org/docs/17/logical-replication-publication.html)

```sql
SELECT c.oid::regclass AS table_name, c.relreplident
FROM pg_class c
WHERE c.relnamespace = 'public'::regnamespace
  AND c.relkind IN ('r','p') AND c.relpersistence='p'
  AND c.relreplident <> 'f'
  AND NOT EXISTS (
    SELECT FROM pg_index i WHERE i.indrelid=c.oid AND i.indisvalid
      AND ((c.relreplident='d' AND i.indisprimary)
        OR (c.relreplident='i' AND i.indisreplident)))
ORDER BY 1;
```

当前版本的三张表有唯一索引但默认没有主键。仅当现场查询、索引定义和原配置匹配时，由 DBA 在源端低峰期执行以下示例。先记录原配置，评估锁等待。若表或索引不匹配，逐表确定复制标识。复查结果应为空，否则暂停发布。

```sql
BEGIN;
SET LOCAL lock_timeout = '3s';
ALTER TABLE public.media REPLICA IDENTITY USING INDEX media_project_id_id_key;
ALTER TABLE public.verification_tokens REPLICA IDENTITY USING INDEX verification_tokens_token_key;
ALTER TABLE public.billing_meter_backups REPLICA IDENTITY USING INDEX billing_meter_backups_stripe_customer_id_meter_id_start_tim_key;
COMMIT;
```

在源库创建本次专用标记表，用于确认最后一笔事务已在目标端提交。表名、发布名、订阅名和复制槽名须未被占用。

```sql
CREATE TABLE public.lf_cutover (token text PRIMARY KEY);
```

仅复制结构到全新空库。检查目标复制标识和权限。初次订阅会自动复制已有数据，不能再导入第 3 节的数据。

```bash
pg_dump --dbname="$SRC" --schema-only --no-owner --no-acl \
  --no-publications --no-subscriptions -f "$D/schema.sql"
psql -X --dbname="$DST" -v ON_ERROR_STOP=1 --single-transaction -f "$D/schema.sql"
```

```sql
-- 源库
CREATE PUBLICATION lf_move_pub FOR TABLES IN SCHEMA public;
-- 在源库保存发布表清单
SELECT schemaname, tablename FROM pg_publication_tables
WHERE pubname='lf_move_pub' ORDER BY 1,2;

-- 目标库单独执行，连接配置由目标 PG 服务端解析，按现场替换
CREATE SUBSCRIPTION lf_move_sub CONNECTION 'service=lf_publisher'
PUBLICATION lf_move_pub WITH (copy_data=true);

-- 目标库核对完整清单，所有表都要达到 r，空结果不通过
SELECT n.nspname, c.relname, r.srsubstate
FROM pg_subscription_rel r JOIN pg_class c ON c.oid=r.srrelid
JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE r.srsubid=(SELECT oid FROM pg_subscription WHERE subname='lf_move_sub')
ORDER BY 1,2;
```

监控目标 `pg_stat_subscription`、错误日志和源 `pg_replication_slots` 的 WAL 积压，防止磁盘耗尽。托管环境不支持上述配置时，可选服务商全量加持续变更同步工具，验证其支持更新和删除，或改用方案 A。[初始同步](https://www.postgresql.org/docs/17/logical-replication-architecture.html)

### 停写追平

按第 2 节停写，确认所有业务事务结束、全部表已就绪。在源端单独提交唯一标记，替换示例值。目标端必须查到同一个值，超时查错，禁止强行放流。

```sql
-- 源库，自动提交
INSERT INTO public.lf_cutover VALUES ('本轮唯一工单号');
-- 目标库
SELECT token FROM public.lf_cutover WHERE token='本轮唯一工单号';
-- 仅查到后，目标库执行
ALTER SUBSCRIPTION lf_move_sub DISABLE;
```

核对序列的 `last_value` 和 `is_called`，如有序列，在目标端按源端最终状态校准。执行第 6 节数据对账。通过后、启用目标应用前，依次在目标删除本轮订阅、确认源复制槽已释放、在源删除本轮发布。两端删除此次创建的标记表，按记录恢复临时变更的复制标识。中止迁移也要清理本轮复制资源。[订阅清理](https://www.postgresql.org/docs/17/sql-dropsubscription.html)

## 5. Redis 如何备份、导入和增量同步

**常规搬迁优先排空后启用空 Redis。** 保留旧站快照供回退。新站使用独立实例，设置 `maxmemory-policy=noeviction`。核实周期任务已注册，再按清单接续未来一次性任务，检查重复执行。原队列已随快照或复制接管时，禁止重复补建。

**全量备份和恢复。** 托管 Redis 使用服务商快照恢复到新实例。自管单主实例可用以下命令将 RDB 拉到备份机。使用有复制权限的专用账号，凭据通过受保护环境提供，按现场配置 TLS 和证书。提前评估快照内存和网络负载。

```bash
redis-cli --tls --cacert "$REDIS_CA" -h "$REDIS_SRC_HOST" -p "$REDIS_SRC_PORT" \
  --user "$REDIS_SRC_USER" --rdb "$D/final.rdb"
redis-check-rdb "$D/final.rdb"
(cd "$D" && shasum -a 256 final.rdb > redis.sha256)
# 接收端
(cd "$D" && shasum -a 256 -c redis.sha256)
```

1. 在独立且已停止的同版本目标上，检查空数据目录、`dir` 和 `dbfilename`。放入已验证的 RDB，按配置命名并设置 Redis 进程读写权限。仓库 Compose 默认位置为 `/data/dump.rdb`。
2. 仅从 RDB 恢复时，首次隔离启动使用 `appendonly no`。已有 AOF 可能优先加载。验证启动日志、`INFO persistence`、`INFO keyspace`、样本值和剩余 TTL。若需 AOF，在加载成功后在线启用，确认重写成功、配置已持久化，并演练重启。
3. 保持消费者关闭，检查 `REDIS_KEY_PREFIX`、队列分片、任务版本、锁、过期任务和对象路径。对照 PG 的 `otel_file_ledger`、`otel_poison_jobs` 及 S3、Doris 实际结果，避免重复入库或重复触发外部操作。快照不能恢复备份之后未持久化的队列写入。

**增量接管只用于确需保留原状态的场景。** 自管单主模式下，在空目标配置源端认证和加密后，将目标设置为源的副本（`REPLICAOF <源主机> <端口>`）。首次同步可能覆盖整个目标。全量完成后自动跟随增量。按第 2 节冻结所有生产者和消费者，保留主从连接。检查 `INFO replication` 的链路为 up、无全量同步、复制 ID 一致，目标已应用偏移达到源端停写后记录的偏移。隔离旧主写入口后，仅在目标执行 `REPLICAOF NO ONE`，更新持久配置和客户端地址，验证重启后角色。复制是异步的，链路异常或未追平时禁止切换。Sentinel、Cluster 和云服务按各自拓扑使用受支持的迁移或切换流程。[Redis 复制](https://redis.io/docs/latest/operate/oss_and_stack/management/replication/)

## 6. 验收与回退

启动应用前，用仓库的 [PG 对账脚本](../scripts/migration/postgres-counts.sql) 核对项目与组织归属、各表行数。检查两端连接的首个有效 schema 均为业务 schema。

```bash
psql -XqAt -F $'\t' -v ON_ERROR_STOP=1 --dbname="$SRC" \
  -f scripts/migration/postgres-counts.sql > "$D/source.tsv"
psql -XqAt -F $'\t' -v ON_ERROR_STOP=1 --dbname="$DST" \
  -f scripts/migration/postgres-counts.sql > "$D/target.tsv"
diff -u "$D/source.tsv" "$D/target.tsv"
```

- 对账无差异后抽查实际字段，尤其是最近修改或删除的记录、权限、Prompt 版本和附件路径。确认 Doris 项目分表及 S3 对象清单与 T0 一致。行数相等无法证明字段内容相同。
- 保持生产入口关闭，先启新 Web 再启新 Worker。用原账号登录、读取历史 trace 和附件、验证加密凭据，再用原 API Key 写入唯一测试 trace，确认完整可查、队列回落、无新增隔离或重复执行。通过后只向新端放流，释放上游缓冲。
- 放流前验收失败，停目标服务，确认源端可写并恢复旧服务和路由。放流后若需回退，先重新缓冲并停写，核对和回补新端的新增、修改、删除、待处理任务与外部副作用，验证后才能切回。保留旧环境和备份至回退期结束。
