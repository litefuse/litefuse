# Litefuse Public API 压测

测试 S3 不可用、Doris 拒写、队列积压和恢复完整性，见[故障压测与恢复对账](./faults.zh-CN.md)。

从仓库根目录用 k6 运行 [public-api.js](./public-api.js)。写入请求经过 Web、S3、Redis 和 Worker，最终可通过 trace 详情接口查询 Doris 中的数据。读场景模拟使用项目密钥的 API 客户端。要测 Tracing 页面的 tRPC 请求，请使用[页面压测脚本](./README.md)。

每轮新建一个专用压测组织（如 `loadtest-日期-批次`），在其中创建压测项目并生成项目密钥。Web 查询和 Worker 写入使用同一项目；若补测 Tracing 页面，`PROJECT_ID` 也指向该项目。组织隔离测试数据，Web、Worker 和存储仍与同一部署的其他组织共享资源。

## 跑通一批数据

1. 在压测机安装 k6（macOS 可用 `brew install k6`），运行 `k6 version` 确认可用。
2. 设置 `BASE_URL` 为实例地址，例如 `https://staging.example.com/litefuse`。保留部署子路径，脚本会追加 `/api/public`。
3. 在环境变量 `PUBLIC_KEY` 和 `SECRET_KEY` 中注入同一测试项目的密钥。写入会生成环境为 `loadtest` 的真实数据。读场景可读取该项目最近 24 小时的数据。

```sh
WRITE_RPS=1 DURATION=1s BATCH_SIZE=20 SAMPLE_EVERY=1 k6 run scripts/loadtest/public-api.js
```

确认摘要中 `batch accepted` 和 `sample visible` 均通过。脚本通过 Basic Auth 向 `POST /api/public/otel/v1/traces` 发送 OTLP JSON，并附带 `x-langfuse-ingestion-version: 4`。每条 trace 包含 1 个根 span 和 19 个直接子 span。它们共用一个 trace ID，各自有独立的 span ID，所有子 span 的 parentSpanId 都指向根 span。回查会核对该 trace 的全部 20 个 observation ID。鉴权失败时检查地址前缀和项目密钥；接收成功但回查超时时，用日志中的 trace ID 排查 Worker 消费及 Doris 写入。

## 选择负载

以下数值是示例，先用低速验证，再逐档调到客户峰值。

```sh
# 写入：25 批/秒 × 40 spans/批 = 1,000 spans/秒；每 20 批抽查一次
WRITE_RPS=25 BATCH_SIZE=40 SAMPLE_EVERY=20 DURATION=5m k6 run scripts/loadtest/public-api.js

# 只读：每秒 5 次列表 + 5 次详情；测试项目最近 24 小时需有 trace
WRITE_RPS=0 READ_RPS=5 DURATION=5m k6 run scripts/loadtest/public-api.js

# 混合：独立调度写入和读取，另有少量抽样回查流量
WRITE_RPS=10 BATCH_SIZE=20 READ_RPS=3 DURATION=5m k6 run scripts/loadtest/public-api.js
```

| 参数 | 默认值 | 含义 |
| --- | --- | --- |
| `WRITE_RPS` / `READ_RPS` | 1 / 0 | 每秒启动的写入批次 / 读取迭代数。0 关闭对应场景 |
| `DURATION` | 30s | 每档发起新迭代的时长。最后一批的回查可能在此后结束 |
| `BATCH_SIZE` | 20 | 每批 span 数。写入时必须为 20 的正整数倍，例如 40 表示每批 2 条完整 trace |
| `SAMPLE_EVERY` | 20 | 对第 1、N+1、2N+1… 个写入批次，若接收成功则抽查首条 trace。0 关闭回查 |
| `AUDIT_EVERY` | 0 | 故障对账。启用后逐批记录入口结果，每 N 批保留一整批 trace 和 span ID，包含失败请求。配合 `--log-format raw --console-output` 使用 |
| `VISIBILITY_TIMEOUT_S` | 60 | 从发起写入到查到样本的时限（秒），等待期间约每秒轮询一次 |
| `PRE_VUS` / `MAX_VUS` | 4 / 50 | 每个启用场景预分配 / 最多使用的虚拟用户数；抽样等待也会占用写入 VU |

读取迭代请求 `GET /api/public/traces`（最近 24 小时，最多 20 条），再从返回结果中轮换选取一条，请求 `GET /api/public/traces/{traceId}`。空列表会导致检查失败，避免把空项目当作有效的查询负载。

## 判断结果

- **入口吞吐**：`accepted_traces` 和 `accepted_spans` 分别统计 HTTP 接收成功的 trace 数和 span 数。用 span 总数除以发压秒数计算实际接收 spans/s，对照 `WRITE_RPS × BATCH_SIZE`。查看 `ingest`、`list`、`detail` 各自的 HTTP p95/p99。
- **用户可见延迟**：`trace_visible_ms` 从发送写入请求起算，到首次查到 trace 及全部 20 个对应 observation 为止，仅统计成功样本。结合 `sample visible` 的成功数和失败数解读；样本超时即失败。抽样用于测延迟，全量完整性需另行对账。
- **目标负载**：任一业务检查失败或出现 `dropped_iterations`，k6 返回非零退出码。有丢迭代时检查压测机资源和 VU 配额；结果应按实际达到的速率报告。
- **Worker 容量**：在同一时间窗观察 `langfuse.otel_grouper.pending_depth`、`langfuse.otel_grouper.pending_oldest_age_ms` 和 Doris 导入耗时。记录稳定档的可见 p95，以及停压后积压恢复到基线所需时间。HTTP 接收成功与 Worker 完成处理是两个时间点。

## 测完后删除压测组织

停止 k6，等 Worker 积压恢复到测试前水平，保存本轮的 k6 摘要和监控结果。核对压测组织名称，在项目设置中删除本轮压测项目。项目删除可能需要几分钟；等组织内的项目列表为空，再进入组织设置删除本轮压测组织。
