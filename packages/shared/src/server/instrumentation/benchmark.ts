// Process-local and shared across Next.js bundles. Never use project IDs, paths,
// request headers or error messages as metric labels.
import { createServer, type Server } from "node:http";
import { hash, timingSafeEqual, randomUUID } from "node:crypto";
import { getHeapStatistics } from "node:v8";
import {
  monitorEventLoopDelay,
  performance,
  PerformanceObserver,
} from "node:perf_hooks";

const descriptions: Record<string, string> = {
  metrics_info: "Metrics contract and process identity",
  scope_active: "Active benchmark attribution lease",
  heap_used_bytes: "V8 heap used",
  heap_limit_bytes: "V8 heap ceiling",
  external_bytes: "External memory",
  rss_bytes: "Resident set size",
  ingest_elapsed_seconds_total: "Time spent processing OTLP batches",
  ingest_errors_total: "Failed batch registrations",
  ingest_requests_total: "Attempted registrations",
  received_spans_total: "Spans successfully registered",
  stage_seconds: "Wall time of each stage",
  stage_errors_total: "Stage failures by error category",
  loop_p95_seconds: "Event loop delay P95 over five seconds",
  loop_p99_seconds: "Event loop delay P99 over five seconds",
  loop_utilization: "Event loop utilization fraction",
  load_field_total: "Sum of numeric Stream Load response fields",
  load_responses_total: "Stream Load responses by result",
  loads_pending: "Loads waiting for concurrency",
  loads_active: "Active loads",
  jobs_completed_total: "Completed jobs",
  row_dead_letter_total: "Dead letters",
  label_deduped_total: "Deduplicated jobs",
  files_processed_total: "Processed files",
};
const metadata = Object.entries(descriptions).flatMap(([key, description]) => [
  "# HELP litefuse_" + key + " " + description,
  "# TYPE litefuse_" +
    key +
    " " +
    (key === "stage_seconds"
      ? "histogram"
      : key.endsWith("_total")
        ? "counter"
        : "gauge"),
]);
const bounds = [
  1,
  5,
  10,
  25,
  50,
  100,
  250,
  500,
  1000,
  2000,
  5000,
  10000,
  30000,
  60000,
  Infinity,
];
type Role = "web" | "worker";
type Stage =
  | "s3_put"
  | "s3_get"
  | "serialize"
  | "redis_register"
  | "transform"
  | "pg_ledger"
  | "spans"
  | "traces_scalar"
  | "other_load"
  | "load_wait"
  | "group"
  | "gc"
  | "doris_query"
  | "doris_pool"
  | "ingestion";
export class BenchmarkRegistry {
  readonly instance = randomUUID();
  readonly values = new Map<string, number>();
  scope = "";
  expires = 0;
  constructor(readonly role: Role) {
    // A first failure must be visible to increase() even on idle nodes.
    for (const stage of role === "web" ? ["s3_put"] : ["s3_get"]) {
      for (const reason of [
        "limited",
        "forbidden",
        "missing",
        "server",
        "timeout",
        "other",
      ])
        this.add(
          'litefuse_stage_errors_total{stage="' +
            stage +
            '",reason="' +
            reason +
            '"}',
          0,
        );
    }
    for (const kind of ["spans", "traces_scalar", "other_load"]) {
      this.add(
        'litefuse_load_responses_total{kind="' +
          kind +
          '",result="publish_timeout"}',
        0,
      );
      this.add(
        'litefuse_load_field_total{kind="' +
          kind +
          '",field="NumberFilteredRows"}',
        0,
      );
    }
    for (const scope of ["benchmark", "other"]) {
      this.add('litefuse_received_spans_total{scope="' + scope + '"}', 0);
      this.add('litefuse_ingest_errors_total{scope="' + scope + '"}', 0);
    }
  }
  add(key: string, n = 1) {
    if (Number.isFinite(n) && n >= 0)
      this.values.set(key, (this.values.get(key) ?? 0) + n);
  }
  observe(stage: Stage, ms: number) {
    const base = "litefuse_stage_seconds";
    const labels = 'stage="' + stage + '"';
    this.add(base + "_sum{" + labels + "}", ms / 1000);
    this.add(base + "_count{" + labels + "}");
    for (const bound of bounds)
      this.add(
        base +
          "_bucket{" +
          labels +
          ',le="' +
          (bound === Infinity ? "+Inf" : bound / 1000) +
          '"}',
        Number(ms <= bound),
      );
  }
  render() {
    const mem = process.memoryUsage();
    return (
      [
        ...metadata,
        'litefuse_metrics_info{role="' +
          this.role +
          '",schema="1",process="' +
          this.instance +
          '"} 1',
        "litefuse_scope_active " + Number(this.expires > Date.now()),
        "litefuse_heap_used_bytes " + mem.heapUsed,
        "litefuse_heap_limit_bytes " + getHeapStatistics().heap_size_limit,
        "litefuse_external_bytes " + mem.external,
        "litefuse_rss_bytes " + mem.rss,

        ...Array.from(this.values, ([k, v]) => k + " " + v),
      ].join("\n") + "\n"
    );
  }
}
const root = globalThis as typeof globalThis & {
  litefuseTelemetry?: BenchmarkRegistry;
};
// Match the public project ID against the SHA-256 fingerprint sent to /scope.
// Authentication uses the separate bearer token, never this fingerprint.
const projectFingerprint = (projectId: string) =>
  hash("sha256", projectId, "hex");
export function startBenchmarkMetrics(
  role: Role,
  pool: () => Promise<string>,
): Server | undefined {
  if (process.env.LITEFUSE_METRICS_ENABLED !== "true" || root.litefuseTelemetry)
    return;
  const token = process.env.LITEFUSE_METRICS_TOKEN ?? "";
  const port = Number(
    process.env.LITEFUSE_METRICS_PORT ?? (role === "web" ? 9464 : 9465),
  );
  if (
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !/^[!-~]{32,256}$/.test(token)
  ) {
    console.error(
      "Invalid Litefuse metrics port or token (minimum 32 characters)",
    );
    return;
  }
  const registry = (root.litefuseTelemetry = new BenchmarkRegistry(role));
  const delay = monitorEventLoopDelay({ resolution: 20 });
  const observer = new PerformanceObserver((list) => {
    for (const entry of list.getEntries())
      registry.observe("gc", entry.duration);
  });
  observer.observe({ entryTypes: ["gc"] });
  delay.enable();
  let mark = performance.eventLoopUtilization();
  const timer = setInterval(() => {
    const next = performance.eventLoopUtilization();
    registry.values.set(
      "litefuse_loop_utilization",
      performance.eventLoopUtilization(next, mark).utilization,
    );
    mark = next;
    for (const q of [95, 99])
      registry.values.set(
        "litefuse_loop_p" + q + "_seconds",
        delay.percentile(q) / 1e9,
      );
    delay.reset();
  }, 5000);
  timer.unref();
  const server = createServer({ requestTimeout: 5000 }, async (req, res) => {
    res.setHeader("Content-Type", "text/plain; version=0.0.4");
    if (req.url === "/metrics" && req.method === "GET") {
      // Prisma emits pool histograms in milliseconds. Retain only numeric
      // series and bucket boundaries, never datasource or client labels.
      let stats = "";
      try {
        stats = (await pool())
          .split("\n")
          .filter((line) =>
            /^prisma_(client_queries_wait(_histogram_ms_(bucket|sum|count))?|pool_connections_(busy|idle|open))(\{le="([0-9.]+|\+Inf)"\})? [0-9.]+$/.test(
              line,
            ),
          )
          .join("\n");
      } catch {
        /* Missing pool data is distinct from zero wait. */
      }
      res.end(registry.render() + stats + "\n");
      return;
    }
    if (req.method === "POST" && req.url === "/scope") {
      const key = Buffer.from(req.headers.authorization ?? "");
      const expected = Buffer.from("Bearer " + token);
      const scope = req.headers["x-scope-digest"];
      if (
        key.length === expected.length &&
        timingSafeEqual(key, expected) &&
        typeof scope === "string" &&
        /^(?:[a-f0-9]{64}|clear|check)$/.test(scope)
      ) {
        if (scope === "check") {
          res.writeHead(204).end();
          return;
        }
        registry.scope = scope;
        registry.expires = scope === "clear" ? 0 : Date.now() + 120000;
        res.writeHead(204).end();
        return;
      }
    }
    res.writeHead(404).end();
  });
  const cleanup = () => {
    clearInterval(timer);
    observer.disconnect();
    delay.disable();
    delete root.litefuseTelemetry;
  };
  server.once("close", cleanup);
  server.once("error", () => {
    cleanup();
    console.error("Litefuse metrics listener unavailable");
  });
  server.listen(port, process.env.LITEFUSE_METRICS_HOST ?? "127.0.0.1");
  server.unref();
  return server;
}
export function ingestionScope(project: string) {
  const r = root.litefuseTelemetry;
  return r && Date.now() < r.expires && r.scope === projectFingerprint(project)
    ? "benchmark"
    : "other";
}
export function recordReception(
  scope: ReturnType<typeof ingestionScope>,
  count: number,
  ms: number,
  ok: boolean,
) {
  const r = root.litefuseTelemetry;
  if (!r) return;
  const labels = '{scope="' + scope + '"}';
  if (ok) r.add("litefuse_received_spans_total" + labels, count);
  else r.add("litefuse_ingest_errors_total" + labels);
  r.add("litefuse_ingest_requests_total" + labels);
  r.add("litefuse_ingest_elapsed_seconds_total" + labels, ms / 1000);
}
export async function timedStage<T>(
  stage: Stage,
  fn: () => Promise<T>,
): Promise<T> {
  const r = root.litefuseTelemetry;
  if (!r) return fn();
  const start = performance.now();
  try {
    return await fn();
  } catch (e) {
    const status = (e as { $metadata?: { httpStatusCode?: number } })?.$metadata
      ?.httpStatusCode;
    const code = String((e as { code?: string })?.code ?? (e as Error)?.name);
    const reason =
      status === 429 || code === "SlowDown"
        ? "limited"
        : status === 403
          ? "forbidden"
          : status === 404
            ? "missing"
            : status && status >= 500
              ? "server"
              : /timeout|ETIMEDOUT/i.test(code)
                ? "timeout"
                : "other";
    r.add(
      'litefuse_stage_errors_total{stage="' +
        stage +
        '",reason="' +
        reason +
        '"}',
    );
    throw e;
  } finally {
    r.observe(stage, performance.now() - start);
  }
}
export function benchmarkStat(stat: string, n: number) {
  const r = root.litefuseTelemetry;
  if (!r) return;
  switch (stat) {
    case "langfuse.otel_group.job_duration_ms":
      r.observe("group", n);
      break;
    case "langfuse.otel_group.load_semaphore_wait_ms":
      r.observe("load_wait", n);
      break;
    case "langfuse.otel_group.loads_active":
    case "langfuse.otel_group.loads_pending":
      r.values.set("litefuse_" + stat.split(".").pop(), n);
      break;
    case "langfuse.otel_group.row_dead_letter":
    case "langfuse.otel_group.label_deduped":
    case "langfuse.otel_group.files_processed":
    case "langfuse.otel_group.jobs_completed":
      r.add("litefuse_" + stat.split(".").pop() + "_total", n);
      break;
  }
}
export function recordLoad(
  table: string,
  result: Record<string, unknown> | null,
) {
  const r = root.litefuseTelemetry;
  if (!r || !result) return;
  const kind = loadKind(table);
  const status =
    result.Status === "Success"
      ? "success"
      : result.Status === "Publish Timeout"
        ? "publish_timeout"
        : result.Status === "Label Already Exists"
          ? "label_exists"
          : "failed";
  r.add(
    'litefuse_load_responses_total{kind="' +
      kind +
      '",result="' +
      status +
      '"}',
  );
  for (const field of [
    "NumberTotalRows",
    "NumberLoadedRows",
    "NumberFilteredRows",
    "LoadBytes",
    "LoadTimeMs",
    "WriteDataTimeMs",
    "CommitAndPublishTimeMs",
  ]) {
    if (typeof result[field] === "number")
      r.add(
        'litefuse_load_field_total{kind="' + kind + '",field="' + field + '"}',
        result[field],
      );
  }
}
export function loadKind(table: string) {
  return table.startsWith("spans_")
    ? "spans"
    : table.startsWith("traces_scalar_")
      ? "traces_scalar"
      : "other_load";
}
