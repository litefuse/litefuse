# Litefuse load tests (k6)

演练 S3 不可用、Doris 拒写或 Worker 积压时，请按[故障压测与恢复对账](./faults.zh-CN.md)直接运行 k6，保留项目直到完成对账。下方一键流程会自动清理项目。

## 一键运行 Public API 和 Tracing 页面压测

准备一个允许密码登录、可创建组织的测试账号，确认目标实例的 Web、Worker 和项目删除队列已启用。测试会写入真实数据，临时项目与该实例的其他项目共享计算和存储资源。远程实例请使用 HTTPS。

```sh
# 在仓库根目录执行。首次运行需要 Node.js 24 和 k6
brew install k6  # macOS，已安装可跳过
cp scripts/loadtest/suite.env.example scripts/loadtest/.env
# 在 .env 中填写 BASE_URL、EMAIL、PASSWORD
pnpm run loadtest

# 临时覆盖负载，先写入并混合读取 2 分钟，再用 5 个虚拟用户测页面 1 分钟
WRITE_RPS=5 BATCH_SIZE=20 READ_RPS=2 API_DURATION=2m VUS=5 PAGE_DURATION=1m pnpm run loadtest
```

环境变量优先于 `scripts/loadtest/.env`。默认两段各跑 30 秒，Public API 每秒写 1 批、每批 1 条 trace（1 个根 span 和 19 个直接子 span）。写入时 `BATCH_SIZE` 按 span 数计，必须为 20 的正整数倍。默认每秒读 1 次列表及详情，Tracing 使用 1 个虚拟用户。可用 `DURATION` 统一设时长，或分别设置 `API_DURATION` 和 `PAGE_DURATION`。更多负载参数见[Public API 指南](./public-api.zh-CN.md)和下方页面说明。

1. 登录后创建本轮独有的组织、项目和项目密钥。自动化忽略外部的 `PROJECT_ID`、`PUBLIC_KEY` 和 `SECRET_KEY`。
2. 先低速写入 1 秒并回查，即使 `WRITE_RPS=0` 也会创建这批数据。再运行 Public API 压测，等列表中的 trace 数达到已接收的根 span 数后运行页面压测。每次等待默认最多 60 秒，可调整 `VISIBILITY_TIMEOUT_S`。
3. 任一步失败即停止后续压测。正常结束、失败或收到 SIGINT/SIGTERM 时，脚本都尝试删除本轮项目，服务端同时撤销密钥。Worker 异步清理数据，脚本等项目删除完成后删除组织。默认最多等 900 秒，可调整 `CLEANUP_TIMEOUT_S`。

报告写入 `scripts/loadtest/results/<批次>/`，可用 `REPORT_DIR` 更改父目录。`summary.json` 记录本轮资源 ID、各阶段负载、结果和清理状态。各阶段的 k6 原始摘要保存在 `smoke.json`、`public-api.json` 和 `tracing.json`。压测或清理失败会返回非零退出码。清理超时或进程被强制终止时，请按报告中的名称和 ID 核对资源，检查 Worker 的项目删除队列，必要时按[手动清理步骤](./public-api.zh-CN.md#测完后删除压测组织)操作。

运行自动化回归测试可用 `pnpm exec node --test scripts/loadtest/suite.test.mjs`。它使用真实 k6 和本地模拟服务，无需账号。

## Standalone web page load test

Load-tests the **web page (tRPC) read endpoints** — the queries the UI fires when
you open a page. Authenticates with a real NextAuth session cookie (not an API
key). Scope is **Doris-backed read queries**: PostgreSQL/S3 queries the pages also
fire (TableViewPresets, comments, media, annotation queues, datasets) are
intentionally excluded so the numbers isolate analytics-DB read latency.

For project-key authentication, OTLP ingestion, REST reads, and Worker visibility checks, see [Public API 压测指南](./public-api.zh-CN.md).

## Structure

```
scripts/loadtest/
├── run.js              # entrypoint — PAGE=<name> selects which page to run
├── lib/
│   ├── config.js       # env vars (BASE_URL, PROJECT_ID, creds, VUS, …) + time windows
│   ├── auth.js         # NextAuth credentials login → session cookie
│   └── trpc.js         # superjson encoding, URL building, metrics, batched runs
├── pages/
│   ├── index.js        # registry — add a page module here to make it runnable
│   └── tracing.js      # Tracing page: list + observations tab + detail (Doris queries)
└── tools/
    ├── har-replay.js   # replay any page's tRPC GETs straight from a browser HAR
    └── trpc-read-simple.js  # minimal hardcoded example (superseded by run.js)
```

## Run

```sh
brew install k6   # once

# default page = tracing, 10 VUs, 1m
PROJECT_ID=<projectId> EMAIL=<email> PASSWORD=<pw> \
  k6 run scripts/loadtest/run.js

# pick a page / tune load
PAGE=tracing VUS=30 DURATION=3m PROJECT_ID=... EMAIL=... PASSWORD=... \
  k6 run scripts/loadtest/run.js

# run every registered page
PAGE=all VUS=20 DURATION=2m ... k6 run scripts/loadtest/run.js

# isolate per-query cost without concurrency contention
PAGE=tracing VUS=1 DURATION=30s ... k6 run scripts/loadtest/run.js

# see error bodies on non-200
DEBUG=1 ... k6 run scripts/loadtest/run.js
```

Env vars (all optional, see `lib/config.js`): `BASE_URL`, `PROJECT_ID`, `EMAIL`,
`PASSWORD`, `PAGE`, `VUS`, `DURATION`, `SLEEP`, `WINDOW_DAYS`.

## Results

Each query reports latency as `lat_<page>_<proc>` (p90/p95/p99). `http_req_failed`
should stay 0. The default thresholds (p95 < 2s, errors < 1%) are starting points —
tune in `run.js`.

> Numbers from a local dev server are for **relative comparison only**: Next.js dev
> is a single unoptimized process, and seed data is tiny. For real read latency,
> run `VUS=1` (strip contention) and/or test against a deployment with realistic
> data volume.

## Adding a page

A page module exports four things (see `pages/tracing.js` as the template):

- `name` — string, used in metric names and `PAGE=<name>`.
- `procs` — array of every tRPC procedure the page fires (for metric declaration).
- `discover(cookie)` _(optional)_ — fetch real ids the page's detail (byId)
  queries need; returns an object passed back into `queries`.
- `queries({ ids })` — returns `[{ proc, input }]`; inputs are plain objects, the
  framework superjson-encodes them (Date fields handled automatically).

Then register it in `pages/index.js`.

**Fastest way to get a new page's queries right:** record a HAR of that page in the
browser (Network tab → Save all as HAR), inspect the real `input` payloads with
`tools/har-replay.js` (or just replay it directly), then transcribe the
Doris-backed ones into a page module. Verify against the running app — input
shapes have gotchas (0-based pagination, Date vs string fields, optional-vs-null).
