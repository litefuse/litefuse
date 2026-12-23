# Litefuse 故障压测与恢复对账

每轮只改变一个依赖，保持写入和读取速率不变。先回答四个问题：上报方收到什么、老数据能不能读、新数据卡在哪一步、恢复后是否补齐或重复。下表是按当前代码推导的预期，实际结果以故障命中证据和对账为准。

## 先测哪些故障

[OTLP v4 入口](../../packages/shared/src/server/otel/OtelIngestionProcessor.ts)先 PUT 事件到 S3，再向 Redis 的项目队列登记文件，完成后返回 2xx。[Worker](../../worker/src/queues/otelGroupJobProcessor.ts)分组下载文件，依次写 Doris 的 spans、traces_scalar 项目分表，最后写 PostgreSQL 文件账本。一次 HTTP 请求、一个文件、一组任务和一个 span 是不同的计量单位。

| 故障与注入方式 | 客户端表现及风险 | 用什么证明，恢复后查什么 |
| --- | --- | --- |
| Web → S3 PUT 失败。仅拒绝 Web 的事件上传，分别测快速拒绝和超时 | 上报可能 5xx 或超时。明确未上传的批次没有待消费文件，服务端无法自行补回。老 trace 详情可能仍可读 | 查 S3 PUT、Web 的 `Failed to upload JSON to S3`、15 秒客户端超时数。回查非 2xx 和超时 ID，区分失败与晚到 |
| Worker → S3 GET 失败。只拦 Worker 下载 | 上报仍可能 2xx，新 trace 延迟或暂不可见。单个文件下载失败会使整组重试 | 查 `download failed`、delayed 和 failed，恢复后核对故障期 2xx 的 ID |
| S3 整体不可用。暂停专用 MinIO | 同时影响新上传和已登记文件的消费。可能出现超时后仍成功的请求 | 分别记录 PUT、GET 错误和在途请求。另测媒体和导出时需确认共用同一存储 |
| Redis 登记失败。单独阻断 Web 到测试 Redis | 若 PUT 已完成，可能留下 S3 有对象但未成功登记的文件。鉴权也可能先受影响 | 以对象时间和 fileKey 查登记、账本。把 SDK 重发与旧对象同时保留的情况单列 |
| Worker 停止。暂停全部测试 Worker | 入口可用，新数据滞后。若只停一副本，可能仅吞吐降低 | 观察 pending 最老年龄和队列深度，恢复时保持原流量，测净消化速率 |
| Doris 拒写。用测试库配额模拟，保留 SQL 读通路 | 入口可能持续 2xx，老数据仍可读，新数据积压。长故障可能耗尽自动重试 | 必须看到对应的 Stream Load 拒绝原因。查两张表的写入、failed、账本及补齐时间 |
| Doris 部分写入。通过测试代理只拒绝 traces_scalar 的 Stream Load | spans 已提交，详情可能从根 span 回退读到，但列表缺数据 | 对照列表与详情，查 `label_deduped`、分表记录与账本，检查重试是否造成重复 |
| Doris 只读路径故障。仅阻断 Web 到 FE 的 SQL 端口 | 列表和详情可能 5xx 或超时，Worker 仍可能正常写入 | 以导入和账本验证写入。查不到时把查询失败和 404 分开 |
| PostgreSQL 不可用。仅阻断测试 Worker 到 PG | 可能在转换或写账本时失败，已写入的组可能重试 | 查 PG 错误发生位置、重试前后的组 ID、Doris 重复行和账本 |

## 怎么跑一轮

1. 使用**独立部署**，核对 Compose 项目、S3 桶、Redis、PG、Doris 库和监控对象。仅新建组织不能隔离这些依赖。先准备回滚操作和超时保护。若影响其他实例、触及预设资源上限或无法监控，立即停压并撤销故障。
2. 按[公共接口指南](./public-api.zh-CN.md)设置同一项目的 `BASE_URL`、`PUBLIC_KEY`、`SECRET_KEY`，先跑通单批并保存一条已可见的 trace ID。独立定期查询这条旧记录，核对响应 ID 和耗时。混合负载的详情请求依赖列表成功，列表失败时会少发详情请求。
3. 在仓库根目录直接运行 k6。当前 `pnpm run loadtest` 会在失败时清理项目，故障演练需要保留数据。以下为低速全量核对轮，另开终端做注入。压测机和监控时钟需同步。

```sh
umask 077
run="scripts/loadtest/results/fault-$(date -u +%Y%m%dT%H%M%SZ)"
mkdir -p "$run"
echo "$run"
WRITE_RPS=1 BATCH_SIZE=20 READ_RPS=1 DURATION=8m SAMPLE_EVERY=10 \
  AUDIT_EVERY=1 VISIBILITY_TIMEOUT_S=30 MAX_VUS=50 \
  k6 run --log-format raw --console-output "$run/audit.log" \
  --out "json=$run/metrics.json" scripts/loadtest/public-api.js
```

4. 前 2 分钟跑基线，确认无错误、老数据可读、新数据可见、无丢迭代。第 2 分钟注入，持续 60 秒后撤销，继续同速发压 5 分钟。分别记下注入、生效、撤销、依赖实际恢复的 UTC 时间。故障没命中或基线不稳则重测。k6 有检查失败时可能非零退出，保留日志继续分析。
5. 正式注入前应先按上述时长跑一轮无故障对照。正式负载轮可用健康时稳定吞吐的 60% 起步，逐步加到客户峰值。例：10 批/秒 × 20 spans/批，`AUDIT_EVERY=100`，`SAMPLE_EVERY=100`。若写请求都卡满 15 秒，光写入就可能占用约 150 个 VU，另留回查余量。检查 `dropped_iterations` 和压测机 CPU、磁盘。高负载时可改用外部指标存储，逐批日志有额外开销。

### S3 整体超时示例

只适用于已运行、原本健康且未暂停的独立 [Compose](../../docker-compose.yml) 环境，使用启动时相同的项目名和文件。先用 `docker compose ps` 确认目标。暂停会挂起连接，不能模拟立即拒绝。只测 PUT 或 GET 时，提前为 Web 和 Worker 分配独立代理或测试身份，仅拒绝对应操作，撤销规则后分别验证上传和下载。

```sh
(
  set -e
  docker compose pause minio
  trap 'docker compose unpause minio' EXIT
  trap 'exit 1' INT TERM
  date -u +%Y-%m-%dT%H:%M:%SZ
  sleep 60
)
date -u +%Y-%m-%dT%H:%M:%SZ
```

中断后检查状态，必要时执行 `docker compose unpause minio`。验证服务健康和真实 PUT/GET 恢复。测试 Worker 暂停时将上面两处服务名换成 `litefuse-worker`。

### Doris 容量不足示例

- **应用拒写演练**。仅在已预置数据的独立测试库操作。先执行 `SHOW DATA` 记录总量和原配额，核准原配额精确值并备好恢复语句。以下用 `lf_fault_test` 示例库，原总量须大于 1 MiB。配额影响整库。确认目标项目确实写入该库。
- **磁盘水位演练**。另用可丢弃的独立 BE 数据卷，按实际版本和配置观测使用率及剩余字节。Doris 4.x 的 FE 高水位限制部分调度，达到禁写水位才会限制导入，BE 也有独立保护。用实际水位、拒写日志和读探针确认影响。避免填满宿主机或共享卷。配额实验不能证明真实磁盘满时的 compaction 或节点表现。[Doris 磁盘容量管理](https://doris.apache.org/docs/4.x/admin-manual/maint-monitor/disk-capacity/)

```sql
USE lf_fault_test;
SHOW DATA;
-- 仅在确认回滚值后执行
ALTER DATABASE lf_fault_test SET DATA QUOTA 1048576;
SHOW DATA;
-- 到时单独执行恢复语句，先将 <原配额字节数> 替换为保存的实际值
-- ALTER DATABASE lf_fault_test SET DATA QUOTA <原配额字节数>;
```

确认 [配额](https://doris.apache.org/docs/4.x/sql-manual/sql-statements/database/ALTER-DATABASE/) 已生效并出现预期拒写，再开始计故障时长。若未命中，恢复原值并记录本轮无效。撤销后复查 [SHOW DATA](https://doris.apache.org/docs/4.x/sql-manual/sql-statements/table-and-view/data-and-status-management/SHOW-DATA/) 并验证新批次导入成功。Stream Load 要看响应体的 Status 和 Message。客户端将 `Publish Timeout` 按已提交处理，另测可见延迟。

## 怎么判定恢复

回到运行 k6 的终端，按实际生效和恢复时间填写。两个时间都省略时只统计整轮。按请求发起时刻归组，跨边界的慢请求仍计入原阶段。

```sh
export FAULT_START='2026-12-21T03:02:00Z' FAULT_END='2026-12-21T03:03:00Z'
node scripts/loadtest/fault-report.mjs "$run/audit.log" > "$run/ingress.json"
# 待读路径恢复、积压消退或达到约定截止时间，再用同一项目密钥核对
node scripts/loadtest/fault-report.mjs "$run/audit.log" --verify \
  > "$run/verified.json" 2> "$run/exceptions.jsonl"
```

- **入口**。按阶段和 HTTP 状态统计批次、span 数、入口 p95。状态 0 表示没有 HTTP 响应，结合 `errorCode` 区分超时与其他网络错误。2xx 批次 / 实发批次为接收率，另列 4xx、5xx、无响应和丢迭代。核对日志中的 2xx span 总数与 k6 的 `accepted_spans`，核对批次数与 ingest 请求数。日志缺失、强制中断、空阶段不能据此宣称完整。
- **可见性**。`SAMPLE_EVERY` 决定在线轮询。入口报告按发起阶段统计在线回查的 `probePassed`、`probeFailed` 和成功样本的 `visibleP95Ms`，未抽查的阶段没有可见性结论。用 k6 时间序列看各阶段 `sample visible` 成功/失败、成功样本 `trace_visible_ms` p95/p99 和老数据读成功率。超时计为超出预算。分别记录撤障至第一条新写可见、至连续 3 个一分钟窗口恢复基线、至故障期间积压清空的时长。若尚未恢复，继续同速观察到预设截止点，另报停压后的排空时间。
- **对账**。`AUDIT_EVERY` 默认 0。启用后每批记录状态，每 N 批保留一整批 ID，从首批开始。设为 1 才能逐条核对所有已记录的写入。`--verify` 只读、串行、最多每秒 5 次，每个 ID 查一次。记录核对起止时间，必要时另存一轮复核。2xx 样本应各见一次对应 observation。404 为 `missing`，缺目标 observation 为 `incomplete`，重复匹配为 `duplicate`，读失败为 `lookupError`。非 2xx 却可见的单列为晚到或待核查，避免直接重发。上述偏差会输出异常 ID 并返回非零。未抽中、查询失败和观察期内未见均不能判定为永久丢失。
- **后台**。每 10 秒收集 `langfuse.otel_grouper.pending_depth`、`pending_oldest_age_ms`、`staging_count`，同时查所有 `otel-ingestion-queue` 分片的 waiting、active、delayed、failed，记录峰值与最老年龄。分组完成后 pending 可降为零，任务仍可能在重试。结合 `[OtelGroupJob]` 的 attempt、spans、scalar、ledger、e2e_lag 以及 `otel_row_dead_letter`、`otel_poison_job` 排查。Worker 停止导致指标断流时，不能按零处理。
- **最终验收**。建议短故障轮要求老数据读符合约定、2xx 全量核对无缺失或重复、无新增未解释的死信、积压在约定时限内回到基线。按测试项目和时间窗比对两张分表与文件账本，按 `project_id, trace_id, start_time, span_id` 查物理重复。详情[可能回退到 spans](../../packages/shared/src/server/repositories/traces.ts)，仅详情通过无法证明 scalar 写入或物理唯一性。SDK 自动重发另开一轮，保留相同 ID 对照。对账和留证完成再删除测试项目。

### 长故障要单独验收

[队列](../../packages/shared/src/server/redis/otelIngestionQueue.ts)每轮共尝试 6 次，指数退避从 5 秒开始，五次等待合计约 155 秒，另加执行时间。低速单独做一轮持续拒写，观察到首个 failed 或达到安全上限时立即恢复。以实际任务状态判断是否耗尽。

[死信消费者](../../worker/src/env.ts)的 `QUEUE_CONSUMER_DEAD_LETTER_RETRY_QUEUE_IS_ENABLED` 默认关闭，先核对实际部署。关闭时要报告仍在 failed 的任务。开启后按[每 10 分钟调度](../../packages/shared/src/server/redis/dlqRetryQueue.ts)，继续观察至少一个完整周期和处理时间，核对 `otel_dlq_redrive` 和 poison 记录。若仍有差异，可在已核准指向测试环境的仓库中运行 `pnpm --filter worker run reconcile-otel-files` 做只读排查。[工具](../../worker/src/scripts/reconcileOtelFiles/index.ts)默认将未完成且不足 80 小时的普通文件视为在途，不能替代分钟级对账。演练中不自动重灌。

每轮报告写清版本和开关、故障命中证据、时间边界、实际负载、接收率、读成功率、超时与晚到数、积压峰值、恢复耗时、核对覆盖数与差异 ID、是否需要人工介入。抽样轮写明分母，例：故障期 2xx 共 12,000 条，抽查 120 条，119 条可见、1 条查询失败。
