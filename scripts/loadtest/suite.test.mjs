import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

// Run the actual k6 scripts against a disposable HTTP fixture, including a base path.
async function run(t, scenario) {
  const dir = await mkdtemp(join(tmpdir(), "litefuse-loadtest-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mutations = [];
  const spans = [];
  let deletes = 0;
  const session = "__Secure-next-auth.session-token.TEST.0=private-session";
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname.slice("/prefix/api/".length);
    const json = (data, status = 200) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(data));
    };
    let body = "";
    for await (const chunk of req) body += chunk;
    if (path === "auth/csrf") {
      res.setHeader("Set-Cookie", "next-auth.csrf-token=token; Path=/prefix");
      return json({ csrfToken: "token" });
    }
    if (path === "auth/callback/credentials") {
      assert.match(req.headers.cookie, /next-auth.csrf-token=token/);
      assert.equal(
        new URLSearchParams(body).get("password"),
        "private-password",
      );
      res.setHeader("Set-Cookie", session + "; Path=/prefix");
      return json({});
    }
    if (path.startsWith("public/")) {
      assert.equal(
        req.headers.authorization,
        "Basic " + Buffer.from("pk:private-secret").toString("base64"),
      );
      if (path === "public/otel/v1/traces") {
        if (scenario === "interrupt") child.kill("SIGINT");
        if (scenario === "rejected") return json({}, 401);
        spans.push(...JSON.parse(body).resourceSpans[0].scopeSpans[0].spans);
        return json({});
      }
      if (path === "public/traces") {
        const roots = spans.filter((s) => !s.parentSpanId);
        return json({
          data: roots.map((s) => ({ id: s.traceId })),
          meta: { totalItems: roots.length },
        });
      }
      const span = spans.find((s) => path.endsWith("/" + s.traceId));
      return json({
        id: span.traceId,
        observations: spans
          .filter((s) => s.traceId === span.traceId)
          .map((s) => ({ id: s.spanId })),
      });
    }
    assert.equal(req.headers.cookie, session);
    const proc = path.slice("trpc/".length);
    const ok = (value) => json({ result: { data: { json: value } } });
    if (req.method === "GET") {
      assert.equal(
        JSON.parse(url.searchParams.get("input")).json.projectId,
        "fresh-project",
      );
      if (scenario === "empty") return ok({ traces: [] });
      return ok({ traces: [{ id: spans[0].traceId, timestamp: new Date() }] });
    }
    const input = JSON.parse(body).json;
    mutations.push([proc, input]);
    if (proc === "organizations.create")
      return ok({ id: "fresh-org", name: input.name });
    if (proc === "projects.create") {
      assert.equal(input.orgId, "fresh-org");
      return ok({ id: "fresh-project", name: input.name });
    }
    if (proc === "projectApiKeys.create") {
      if (scenario === "partial") return json({}, 403);
      return ok({ id: "key", publicKey: "pk", secretKey: "private-secret" });
    }
    if (
      proc === "organizations.delete" &&
      (scenario === "timeout" || (scenario === "success" && deletes++ === 0))
    ) {
      return json(
        {
          error: {
            json: {
              message:
                "Deletion of your projects is still being processed, please try deleting the organization later",
            },
          },
        },
        403,
      );
    }
    return ok(true);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const child = spawn(process.execPath, ["suite.mjs"], {
    cwd: import.meta.dirname,
    env: {
      PATH: process.env.PATH,
      BASE_URL: `http://127.0.0.1:${server.address().port}/prefix/`,
      EMAIL: "test@example.org",
      PASSWORD: "private-password",
      PROJECT_ID: "existing",
      REPORT_DIR: dir,
      DURATION: "1s",
      CLEANUP_TIMEOUT_S: scenario === "success" ? "10" : "1",
      VISIBILITY_TIMEOUT_S: "2",
    },
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (chunk) => (output += chunk));
  const [code] = await once(child, "close");
  assert.equal(code === 0, scenario === "success", output);
  const [name] = await readdir(dir);
  assert.ok(name, output);
  const files = join(dir, name);
  for (const file of await readdir(files))
    output += await readFile(join(files, file), "utf8");
  assert.doesNotMatch(output, /private-(password|secret|session)/);
  assert.deepEqual(
    mutations.filter(([proc]) => proc.endsWith(".delete")),
    [
      ["projects.delete", { projectId: "fresh-project" }],
      ["organizations.delete", { orgId: "fresh-org" }],
      ...(scenario === "success"
        ? [["organizations.delete", { orgId: "fresh-org" }]]
        : []),
    ],
    output,
  );
  const report = JSON.parse(
    await readFile(join(files, "summary.json"), "utf8"),
  );
  assert.equal(report.status, scenario === "success" ? "passed" : "failed");
  assert.equal(report.cleanup, scenario === "timeout" ? "failed" : "passed");
  if (scenario === "success") {
    assert.ok(spans.length >= 40);
    const traces = Map.groupBy(spans, (s) => s.traceId);
    assert.equal(
      report.stages.smoke.acceptedTraces +
        report.stages["public-api"].acceptedTraces,
      traces.size,
    );
    for (const group of traces.values()) {
      assert.equal(group.length, 20);
      assert.equal(new Set(group.map((s) => s.spanId)).size, 20);
      const roots = group.filter((s) => !s.parentSpanId);
      assert.equal(roots.length, 1);
      assert.equal(
        group.filter((s) => s.parentSpanId === roots[0].spanId).length,
        19,
      );
    }
    assert.equal(report.stages.tracing.status, "passed");
  } else if (scenario === "empty") {
    assert.equal(report.stages.tracing.status, "failed");
  } else if (scenario !== "timeout") {
    assert.equal(report.stages.tracing, undefined);
  }
}

for (const scenario of [
  "success",
  "partial",
  "rejected",
  "interrupt",
  "timeout",
  "empty",
]) {
  test(`load test suite: ${scenario}`, { timeout: 30000 }, (t) =>
    run(t, scenario),
  );
}
