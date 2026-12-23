// Summarize public-api.js audit logs by send time. Only --verify makes requests.
import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";

const [, , file, mode, extra] = process.argv;
if (!file || (mode && mode !== "--verify") || extra) {
  throw new Error("Usage: node fault-report.mjs LOG [--verify]");
}
const { BASE_URL, PUBLIC_KEY, SECRET_KEY, FAULT_START, FAULT_END } =
  process.env;
const verify = mode === "--verify";
if (verify && (!BASE_URL || !PUBLIC_KEY || !SECRET_KEY)) {
  throw new Error("Verification needs BASE_URL, PUBLIC_KEY and SECRET_KEY");
}
const start = Date.parse(FAULT_START);
const end = Date.parse(FAULT_END);
const split = FAULT_START !== undefined || FAULT_END !== undefined;
if (split && !(start < end)) {
  throw new Error(
    "Provide both FAULT_START and FAULT_END in chronological order (ISO UTC)",
  );
}

async function lookup(traceId, spanId) {
  const url = BASE_URL.replace(/\/+$/, "") + "/api/public/traces/" + traceId;
  const authorization =
    "Basic " + Buffer.from(PUBLIC_KEY + ":" + SECRET_KEY).toString("base64");
  try {
    const response = await fetch(url, {
      headers: { authorization },
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    if (response.status !== 200) {
      await response.body?.cancel();
      return response.status === 404 ? "missing" : "lookupError";
    }
    const trace = await response.json();
    if (trace?.id !== traceId || !Array.isArray(trace.observations))
      return "lookupError";
    const matches = trace.observations.filter((o) => o.id === spanId).length;
    return matches === 1 ? "visible" : matches ? "duplicate" : "incomplete";
  } catch {
    return "lookupError";
  }
}

const groups = new Map();
const prefix = "LF_AUDIT ";
const probePrefix = "LF_PROBE ";
let sampled = 0;
for await (const line of createInterface({ input: createReadStream(file) })) {
  const probe = line.startsWith(probePrefix);
  if (!probe && !line.startsWith(prefix)) continue;
  const { sentAt, elapsedMs, status, errorCode, size, ids, visible } =
    JSON.parse(line.slice(probe ? probePrefix.length : prefix.length));
  if (
    !Number.isSafeInteger(sentAt) ||
    !Number.isFinite(elapsedMs) ||
    !Number.isInteger(status)
  ) {
    throw new Error("Invalid audit record");
  }
  const phase = !split
    ? "all"
    : sentAt < start
      ? "baseline"
      : sentAt < end
        ? "fault"
        : "recovery";
  const key = [phase, status, errorCode].join("/");
  if (!groups.has(key)) {
    groups.set(key, {
      phase,
      status,
      errorCode,
      spans: 0,
      sampled: 0,
      durations: [],
      probeDurations: [],
      probeFailed: 0,
      ...(verify && {
        visible: 0,
        missing: 0,
        incomplete: 0,
        duplicate: 0,
        lookupError: 0,
      }),
    });
  }
  const group = groups.get(key);
  if (probe) {
    if (visible) group.probeDurations.push(elapsedMs);
    else group.probeFailed++;
    continue;
  }
  if (
    !Number.isSafeInteger(size) ||
    size < 1 ||
    !Array.isArray(ids) ||
    (ids.length && ids.length !== size)
  ) {
    throw new Error("Invalid audit batch");
  }
  group.spans += size;
  group.durations.push(elapsedMs);
  group.sampled += ids.length;
  sampled += ids.length;
  if (!verify) continue;
  for (const [traceId, spanId] of ids) {
    if (!/^[0-9a-f]{32}$/.test(traceId) || !/^[0-9a-f]{16}$/.test(spanId)) {
      throw new Error("Invalid trace or span ID");
    }
    const result = await lookup(traceId, spanId);
    group[result]++;
    const accepted = status >= 200 && status < 300;
    if (result !== (accepted ? "visible" : "missing")) {
      console.error(
        JSON.stringify({ phase, status, sentAt, traceId, spanId, result }),
      );
      process.exitCode = 1;
    }
    // Bound the additional read traffic during recovery to at most 5 requests/s.
    await sleep(200);
  }
}
if (!sampled)
  throw new Error("No audit IDs found. Check AUDIT_EVERY and --log-format raw");
function p95(durations) {
  durations.sort((a, b) => a - b);
  return durations[Math.ceil(durations.length * 0.95) - 1];
}
const rows = Array.from(
  groups.values(),
  ({ durations, probeDurations, ...group }) => {
    return {
      ...group,
      batches: durations.length,
      p95Ms: p95(durations),
      probePassed: probeDurations.length,
      visibleP95Ms: p95(probeDurations),
    };
  },
);
console.log(JSON.stringify(rows, null, 2));
