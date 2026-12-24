// Run from the repository root. See public-api.zh-CN.md for workload and metrics.
import { check, sleep } from "k6";
import encoding from "k6/encoding";
import exec from "k6/execution";
import http from "k6/http";
import { Counter, Trend } from "k6/metrics";

function integer(name, fallback, min) {
  const value = Number(__ENV[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < min) {
    throw new Error(`${name} must be an integer >= ${min}`);
  }
  return value;
}

const { BASE_URL, PUBLIC_KEY, SECRET_KEY } = __ENV;
if (!BASE_URL || !PUBLIC_KEY || !SECRET_KEY) {
  throw new Error(
    "Set BASE_URL, PUBLIC_KEY and SECRET_KEY for the test project",
  );
}
const api = BASE_URL.replace(/\/+$/, "") + "/api/public";
const headers = {
  Authorization: "Basic " + encoding.b64encode(`${PUBLIC_KEY}:${SECRET_KEY}`),
  "Content-Type": "application/json",
};

const writeRate = integer("WRITE_RPS", 1, 0);
const readRate = integer("READ_RPS", 0, 0);
if (!writeRate && !readRate) throw new Error("Enable WRITE_RPS or READ_RPS");
const spansPerTrace = 20;
const batchSize = integer("BATCH_SIZE", spansPerTrace, 1);
if (writeRate && batchSize % spansPerTrace !== 0)
  throw new Error("BATCH_SIZE must be a multiple of 20 spans");
const tracesPerBatch = batchSize / spansPerTrace;
const acceptedTraces = new Counter("accepted_traces");
const sampleEvery = integer("SAMPLE_EVERY", 20, 0);
const auditEvery = integer("AUDIT_EVERY", 0, 0);
const visibilitySeconds = integer("VISIBILITY_TIMEOUT_S", 60, 1);
const preAllocatedVUs = integer("PRE_VUS", 4, 1);
const maxVUs = integer("MAX_VUS", 50, preAllocatedVUs);
const acceptedSpans = new Counter("accepted_spans");
const visibleMs = new Trend("trace_visible_ms", true);
const pendingOrVisible = http.expectedStatuses(200, 404);
const scenarios = {};
for (const [name, rate] of Object.entries({
  write: writeRate,
  read: readRate,
})) {
  if (!rate) continue;
  scenarios[name] = {
    executor: "constant-arrival-rate",
    exec: name,
    rate,
    timeUnit: "1s",
    duration: __ENV.DURATION || "30s",
    preAllocatedVUs,
    maxVUs,
    gracefulStop: `${visibilitySeconds + 35}s`,
  };
}
const thresholds = { checks: ["rate==1"], dropped_iterations: ["count==0"] };
// Tagged submetrics print separate latency distributions in the CLI summary.
for (const endpoint of [
  ...(writeRate ? ["ingest"] : []),
  ...(readRate ? ["list", "detail"] : []),
]) {
  thresholds[`http_req_duration{endpoint:${endpoint}}`] = [];
}
export const options = {
  scenarios,
  thresholds,
  summaryTrendStats: ["avg", "p(50)", "p(95)", "p(99)", "max"],
  // Trace IDs and rolling timestamps would otherwise create a series per URL.
  systemTags: [
    "status",
    "method",
    "name",
    "scenario",
    "expected_response",
    "check",
  ],
};

function params(endpoint) {
  return {
    headers,
    redirects: 0,
    timeout: "15s",
    tags: { name: endpoint, endpoint },
  };
}

function randomHex(bytes) {
  return Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

function makeSpan(now, traceId, parentSpanId) {
  return {
    traceId,
    parentSpanId,
    spanId: randomHex(8),
    name: parentSpanId
      ? "litefuse-api-loadtest-child"
      : "litefuse-api-loadtest",
    kind: 1,
    startTimeUnixNano: `${now - (parentSpanId ? 9 : 10)}000000`,
    endTimeUnixNano: `${parentSpanId ? now - 1 : now}000000`,
    attributes: [
      { key: "langfuse.environment", value: { stringValue: "loadtest" } },
    ],
  };
}

function json(res) {
  try {
    return res.json();
  } catch {
    return null;
  }
}

function waitForTrace(spans, sentAt) {
  const { traceId } = spans[0];
  const deadline = sentAt + visibilitySeconds * 1000;
  while (Date.now() < deadline) {
    const res = http.get(`${api}/traces/${traceId}`, {
      ...params("probe"),
      responseCallback: pendingOrVisible,
      timeout: Math.max(1, Math.min(15000, deadline - Date.now())),
    });
    if (![200, 404].includes(res.status)) break;
    const trace = res.status === 200 ? json(res) : null;
    if (
      trace?.id === traceId &&
      spans.every((span) =>
        trace.observations?.some((o) => o.id === span.spanId),
      )
    ) {
      const elapsed = Date.now() - sentAt;
      if (elapsed > visibilitySeconds * 1000) break;
      visibleMs.add(elapsed);
      return true;
    }
    sleep(Math.min(1, Math.max(0, deadline - Date.now()) / 1000));
  }
  console.warn(
    `Sample not visible within probe budget or lookup failed: ${traceId}`,
  );
  return false;
}

export function write() {
  const now = Date.now();
  const spans = [];
  for (let i = 0; i < tracesPerBatch; i++) {
    const root = makeSpan(now, randomHex(16));
    spans.push(root);
    for (let j = 1; j < spansPerTrace; j++)
      spans.push(makeSpan(now, root.traceId, root.spanId));
  }
  const payload = JSON.stringify({
    resourceSpans: [
      {
        resource: { attributes: [] },
        scopeSpans: [{ scope: { name: "litefuse-loadtest" }, spans }],
      },
    ],
  });
  const sentAt = Date.now();
  const res = http.post(`${api}/otel/v1/traces`, payload, {
    ...params("ingest"),
    headers: { ...headers, "x-langfuse-ingestion-version": "4" },
  });
  // Keep failed and ambiguous writes too. A timeout can follow a successful upload.
  if (auditEvery) {
    const sampled = exec.scenario.iterationInTest % auditEvery === 0;
    console.log(
      "LF_AUDIT " +
        JSON.stringify({
          sentAt,
          elapsedMs: Date.now() - sentAt,
          status: res.status,
          errorCode: res.status === 0 ? res.error_code : undefined,
          size: spans.length,
          ids: sampled
            ? spans.map(({ traceId, spanId }) => [traceId, spanId])
            : [],
        }),
    );
  }
  if (
    !check(res, { "batch accepted": (r) => r.status >= 200 && r.status < 300 })
  ) {
    if (exec.scenario.iterationInTest === 0)
      console.warn(`Ingestion returned HTTP ${res.status}`);
    return;
  }
  acceptedTraces.add(tracesPerBatch);
  acceptedSpans.add(spans.length);
  if (sampleEvery && exec.scenario.iterationInTest % sampleEvery === 0) {
    const visible = waitForTrace(spans.slice(0, spansPerTrace), sentAt);
    check(visible, { "sample visible": (ok) => ok });
    if (auditEvery) {
      console.log(
        "LF_PROBE " +
          JSON.stringify({
            sentAt,
            status: res.status,
            visible,
            elapsedMs: Date.now() - sentAt,
          }),
      );
    }
  }
}

export function read() {
  const from = encodeURIComponent(
    new Date(Date.now() - 86400000).toISOString(),
  );
  const list = http.get(
    `${api}/traces?limit=20&fromTimestamp=${from}`,
    params("list"),
  );
  const rows = list.status === 200 ? json(list)?.data : null;
  if (
    !check(rows, {
      "list contains traces": (v) => Array.isArray(v) && v.length > 0,
    })
  ) {
    if (exec.scenario.iterationInTest === 0)
      console.warn(
        `Trace list returned HTTP ${list.status}; expected recent traces`,
      );
    return;
  }
  const id = rows[exec.scenario.iterationInTest % rows.length].id;
  const detail = http.get(
    `${api}/traces/${encodeURIComponent(id)}`,
    params("detail"),
  );
  check(detail, {
    "detail matches trace": (r) => r.status === 200 && json(r)?.id === id,
  });
}
