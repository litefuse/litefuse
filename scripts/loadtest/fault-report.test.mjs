import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const run = promisify(execFile);

async function fixture(t, handler) {
  const dir = await mkdtemp(join(tmpdir(), "litefuse-fault-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (req.method === "POST") return handler(req, res);
    const match = /^\/prefix\/api\/public\/traces\/([a-f0-9]{32})$/.exec(
      req.url,
    );
    if (!match) {
      res.statusCode = 400;
      return res.end("{}");
    }
    return handler(req, res, match[1]);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  return {
    file: join(dir, "audit.log"),
    options: {
      cwd: import.meta.dirname,
      env: {
        PATH: process.env.PATH,
        BASE_URL: `http://127.0.0.1:${server.address().port}/prefix/`,
        PUBLIC_KEY: "pk",
        SECRET_KEY: "test-secret",
      },
    },
  };
}

test("the fixture rejects non-trace IDs and serves JSON without MIME sniffing", async (t) => {
  const { options } = await fixture(t, (_req, res) => res.end("{}"));
  const url = options.env.BASE_URL + "api/public/traces/";
  const invalid = await fetch(url + "%3Cscript%3E");
  assert.equal(invalid.status, 400);
  const valid = await fetch(url + "a".repeat(32));
  assert.equal(valid.headers.get("content-type"), "application/json");
  assert.equal(valid.headers.get("x-content-type-options"), "nosniff");
});

test("k6 records entire sampled batches and verification reads only those IDs", async (t) => {
  const saved = new Map();
  let reads = 0;
  const { file, options } = await fixture(t, async (req, res, id) => {
    if (req.method === "POST") {
      assert.equal(req.url, "/prefix/api/public/otel/v1/traces");
      let body = "";
      for await (const chunk of req) body += chunk;
      for (const span of JSON.parse(body).resourceSpans[0].scopeSpans[0]
        .spans) {
        assert.match(span.traceId, /^[a-f0-9]{32}$/);
        assert.match(span.spanId, /^[a-f0-9]{16}$/);
        if (!saved.has(span.traceId)) saved.set(span.traceId, []);
        saved.get(span.traceId).push({ id: span.spanId });
      }
      return res.end("{}");
    }
    reads++;
    res.end(JSON.stringify({ id, observations: saved.get(id) }));
  });
  await run(
    "k6",
    [
      "run",
      "--quiet",
      "--no-usage-report",
      "--log-format",
      "raw",
      "--console-output",
      file,
      "public-api.js",
    ],
    {
      ...options,
      env: {
        ...options.env,
        DURATION: "1s",
        WRITE_RPS: "3",
        BATCH_SIZE: "40",
        SAMPLE_EVERY: "2",
        AUDIT_EVERY: "2",
      },
    },
  );
  const log = await readFile(file, "utf8");
  assert.doesNotMatch(log, /test-secret|Authorization|resourceSpans/);
  const probes = reads;
  const { stdout } = await run(
    process.execPath,
    ["fault-report.mjs", file, "--verify"],
    options,
  );
  const [row] = JSON.parse(stdout);
  assert.equal(saved.size, row.batches * 2);
  assert.equal(row.spans, saved.size * 20);
  assert.equal(row.sampled, Math.ceil(row.batches / 2) * 40);
  assert.equal(row.visible, row.sampled);
  assert.equal(row.probePassed, probes);
  assert.ok(row.visibleP95Ms >= 0);
  assert.equal(reads - probes, row.sampled);
});

test("distinguishes late arrivals from missing, partial, duplicate and unreadable results", async (t) => {
  const sid = "a".repeat(16);
  const { file, options } = await fixture(t, (_req, res, id) => {
    const n = Number(id[0]);
    if (n === 1 || n === 5) res.statusCode = 404;
    if (n === 2) res.statusCode = 503;
    const observations = Array(n === 3 ? 0 : n === 4 ? 2 : 1).fill({ id: sid });
    res.end(JSON.stringify({ id, observations }));
  });
  const records = [200, 200, 200, 200, 200, 503, 0].map(
    (status, i) =>
      "LF_AUDIT " +
      JSON.stringify({
        sentAt: i * 1000,
        elapsedMs: 1,
        status,
        size: 1,
        ids: [[String(i).repeat(32), sid]],
      }),
  );
  const probe =
    'LF_PROBE {"sentAt":1000,"status":200,"elapsedMs":30000,"visible":false}';
  await writeFile(
    file,
    ["Ingestion returned HTTP 503", ...records, probe].join("\n"),
  );
  options.env.FAULT_START = new Date(1000).toISOString();
  options.env.FAULT_END = new Date(6000).toISOString();
  const summary = await run(
    process.execPath,
    ["fault-report.mjs", file],
    options,
  );
  assert.equal(JSON.parse(summary.stdout)[1].batches, 4);
  await assert.rejects(
    run(process.execPath, ["fault-report.mjs", file, "--verify"], options),
    (error) => {
      assert.equal(error.code, 1);
      const [before, fault, rejected, after] = JSON.parse(error.stdout);
      assert.equal(before.phase, "baseline");
      assert.equal(before.visible, 1);
      assert.equal(fault.phase, "fault");
      assert.equal(fault.probeFailed, 1);
      for (const key of ["missing", "lookupError", "incomplete", "duplicate"])
        assert.equal(fault[key], 1);
      assert.equal(rejected.missing, 1);
      assert.equal(after.phase, "recovery");
      assert.equal(after.status, 0);
      assert.equal(after.visible, 1);
      assert.equal(error.stderr.trim().split("\n").length, 5);
      return true;
    },
  );
});

test("k6 retains rejected writes even when its threshold fails", async (t) => {
  const { file, options } = await fixture(t, (req, res) => {
    res.writeHead(req.method === "POST" ? 503 : 404);
    res.end("{}");
  });
  await assert.rejects(
    run(
      "k6",
      [
        "run",
        "--quiet",
        "--no-usage-report",
        "--log-format",
        "raw",
        "--console-output",
        file,
        "public-api.js",
      ],
      {
        ...options,
        env: { ...options.env, DURATION: "1s", AUDIT_EVERY: "1" },
      },
    ),
    { code: 99 },
  );
  const { stdout } = await run(
    process.execPath,
    ["fault-report.mjs", file, "--verify"],
    options,
  );
  const [row] = JSON.parse(stdout);
  assert.equal(row.status, 503);
  assert.ok(row.spans > 0);
  assert.equal(row.missing, row.spans);
});
