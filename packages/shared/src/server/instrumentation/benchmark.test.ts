import assert from "node:assert/strict";
import { once } from "node:events";
import { createHash, randomBytes } from "node:crypto";
import { test } from "node:test";
import { createServer } from "node:net";
import {
  benchmarkStat,
  startBenchmarkMetrics,
  ingestionScope,
  recordReception,
  timedStage,
  recordLoad,
} from "./benchmark";

test("private v1 telemetry distinguishes scopes without exporting project or error details", async (t) => {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  assert.ok(address && typeof address === "object");
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const token = randomBytes(24).toString("hex");
  const before = { ...process.env };
  Object.assign(process.env, {
    LITEFUSE_METRICS_ENABLED: "true",
    LITEFUSE_METRICS_HOST: "127.0.0.1",
    LITEFUSE_METRICS_PORT: String(address.port),
    LITEFUSE_METRICS_TOKEN: token,
  });
  const server = startBenchmarkMetrics(
    "web",
    async () =>
      'prisma_pool_connections_busy 3\nprisma_pool_connections_busy{db="private"} 7',
  );
  assert.ok(server);
  t.after(() => {
    server.close();
    process.env = before;
  });
  await once(server, "listening");
  const url = "http://127.0.0.1:" + address.port;
  const update = (value: string, key: string) =>
    fetch(url + "/scope", {
      method: "POST",
      headers: { authorization: "Bearer " + key, "x-scope-digest": value },
    });
  const hash = createHash("sha256").update("private").digest("hex");
  assert.equal((await update(hash, "wrong")).status, 404);
  assert.equal((await update(hash, token)).status, 204);
  recordReception(ingestionScope("private"), 1200, 25, true);
  recordReception(ingestionScope("other"), 300, 40, true);
  await assert.rejects(
    timedStage("s3_get", async () => {
      throw new Error("private");
    }),
  );
  recordLoad("spans_private", {
    Status: "Publish Timeout",
    NumberLoadedRows: 42,
  });
  benchmarkStat("langfuse.otel_group.load_semaphore_wait_ms", 21);
  const output = await (await fetch(url + "/metrics")).text();
  assert.match(output, /prisma_pool_connections_busy 3/);
  assert.match(output, /scope="benchmark"} 1200/);
  assert.match(output, /scope="other"} 300/);
  assert.match(output, /stage="load_wait",le="0.025"} 1/);
  assert.match(output, /result="publish_timeout"} 1/);
  assert.match(output, /stage="s3_get",reason="other"} 1/);
  for (const secret of ["private", token, hash])
    assert.ok(!output.includes(secret));
  assert.equal((await update("clear", token)).status, 204);
  assert.equal(ingestionScope("private"), "other");
});
