// One isolated run. Only IDs returned by this run's create mutations may be deleted.
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const { BASE_URL, EMAIL, PASSWORD, REPORT_DIR } = process.env;
if (!BASE_URL || !EMAIL || !PASSWORD) {
  throw new Error(
    "Set BASE_URL, EMAIL and PASSWORD in scripts/loadtest/.env or the environment",
  );
}
const url = new URL(BASE_URL);
if (
  !["https:", "http:"].includes(url.protocol) ||
  url.username ||
  url.password ||
  url.search ||
  url.hash
) {
  throw new Error(
    "Expected an HTTP(S) base URL without credentials, query or fragment",
  );
}
const base = url.href.replace(/\/+$/, "");
const name = `loadtest-${Date.now()}-${crypto.randomUUID().slice(0, 8)}`;
const dir = resolve(
  REPORT_DIR || resolve(import.meta.dirname, "results"),
  name,
);
const report = {
  name,
  base,
  stages: {},
  cleanup: "pending",
  status: "running",
};
const save = () =>
  writeFileSync(
    resolve(dir, "summary.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
const visibility = Number(process.env.VISIBILITY_TIMEOUT_S ?? 60);
const cleanup = Number(process.env.CLEANUP_TIMEOUT_S ?? 900);
if (![visibility, cleanup].every((n) => Number.isSafeInteger(n) && n > 0)) {
  throw new Error("Timeouts must be positive integers in seconds");
}

let child;
let interrupted;
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    interrupted = signal;
    child?.kill("SIGINT");
    console.warn(`${signal}: stopping load and waiting for cleanup`);
  });
}
function checkInterrupt() {
  if (interrupted) throw new Error(interrupted);
}

async function request(path, options) {
  return fetch(base + "/api/" + path, {
    redirect: "error",
    signal: AbortSignal.timeout(60000),
    ...options,
  });
}

function cookies(response, pattern) {
  return response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .filter((c) => pattern.test(c))
    .join("; ");
}

async function login() {
  const csrf = await request("auth/csrf");
  const { csrfToken } = await csrf.json();
  if (!csrfToken) throw new Error("Missing CSRF token");
  const res = await request("auth/callback/credentials", {
    method: "POST",
    headers: { Cookie: cookies(csrf, /next-auth\.csrf-token/) },
    body: new URLSearchParams({
      csrfToken,
      email: EMAIL,
      password: PASSWORD,
      callbackUrl: base,
      json: "true",
    }),
  });
  // Preserve secure prefixes, region suffixes and chunk numbers.
  const session = cookies(
    res,
    /^(?:__Secure-)?next-auth\.session-token(?:\.[^=]+)?=.+/,
  );
  if (!res.ok || !session)
    throw new Error("Login failed. Check credentials and password sign-in.");
  return session;
}

async function mutate(proc, input) {
  const res = await request("trpc/" + proc, {
    method: "POST",
    headers: { Cookie: session, "Content-Type": "application/json" },
    body: JSON.stringify({ json: input }),
  });
  const data = await res.json().catch(() => null);
  if (
    proc === "organizations.delete" &&
    res.status === 403 &&
    data?.error?.json?.message?.startsWith(
      "Deletion of your projects is still being processed",
    )
  ) {
    return false;
  }
  const result = data?.result?.data?.json;
  if (!res.ok || !result)
    throw new Error(`${proc} failed (HTTP ${res.status})`);
  return result;
}

async function create(proc, input) {
  checkInterrupt();
  const resource = await mutate(proc, { name, ...input });
  if (resource.name !== name || !resource.id)
    throw new Error(`Unexpected ${proc} response`);
  return resource.id;
}

async function teardown() {
  const { projectId, orgId } = report;
  if (!orgId) return;
  if (projectId) {
    // The server revokes the project's keys immediately and queues storage deletion.
    await mutate("projects.delete", { projectId });
    console.log("Waiting for Worker to finish project deletion…");
  }
  const deadline = Date.now() + cleanup * 1000;
  while (!(await mutate("organizations.delete", { orgId }))) {
    await sleep(Math.min(5000, Math.max(0, deadline - Date.now())));
    if (Date.now() >= deadline) throw new Error("Project deletion timed out");
  }
  console.log(`Deleted ${name}`);
}

const duration = process.env.DURATION || "30s";
const apiLoad = {
  DURATION: process.env.API_DURATION || duration,
  WRITE_RPS: "1",
  READ_RPS: "1",
  BATCH_SIZE: "20",
  SAMPLE_EVERY: "20",
  PRE_VUS: "4",
  MAX_VUS: "50",
};
const pageLoad = {
  DURATION: process.env.PAGE_DURATION || duration,
  PAGE: "tracing",
  VUS: "1",
  SLEEP: "0.3",
  WINDOW_DAYS: "1",
};
for (const load of [apiLoad, pageLoad]) {
  for (const key of Object.keys(load)) {
    if (key !== "DURATION" && process.env[key] !== undefined)
      load[key] = process.env[key];
  }
}

async function run(stage, script, load, auth) {
  checkInterrupt();
  const result = { status: "failed", load };
  report.stages[stage] = result;
  const output = resolve(dir, stage + ".json");
  console.log(`\nRunning ${stage} (${load.DURATION})`);
  child = spawn(
    "k6",
    ["run", "--quiet", "--no-usage-report", "--summary-export", output, script],
    {
      cwd: import.meta.dirname,
      stdio: "inherit",
      // Never forward login credentials, existing project keys or k6 output overrides.
      env: {
        PATH: process.env.PATH,
        BASE_URL: base,
        VISIBILITY_TIMEOUT_S: String(visibility),
        ...load,
        ...auth,
      },
    },
  );
  const [code] = await once(child, "close");
  child = undefined;
  checkInterrupt();
  // k6 still exports useful metrics when a threshold fails.
  if (existsSync(output)) {
    const { metrics } = JSON.parse(readFileSync(output, "utf8"));
    result.httpP95Ms = metrics.http_req_duration?.["p(95)"];
    result.checks = metrics.checks;
    result.iterations = metrics.iterations?.count;
    result.acceptedTraces = metrics.accepted_traces?.count;
    result.acceptedSpans = metrics.accepted_spans?.count;
    result.visibleP95Ms = metrics.trace_visible_ms?.["p(95)"];
  }
  if (code !== 0) throw new Error(`${stage} failed (k6 exit ${code})`);
  if (!result.iterations || !result.checks?.passes)
    throw new Error(`${stage}: no successful iterations`);
  result.status = "passed";
  save();
  return result.acceptedTraces || 0;
}

// Wait for the isolated project's list
// to catch up before measuring reads, including when sampling is disabled.
async function waitForTraces(auth, expected) {
  const authorization =
    "Basic " +
    Buffer.from(auth.PUBLIC_KEY + ":" + auth.SECRET_KEY).toString("base64");
  const from = encodeURIComponent(
    new Date(Date.now() - 86400000).toISOString(),
  );
  const deadline = Date.now() + visibility * 1000;
  do {
    checkInterrupt();
    const res = await request(
      `public/traces?limit=1&fields=core&fromTimestamp=${from}`,
      {
        headers: { authorization },
        signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())),
      },
    );
    if (!res.ok) throw new Error(`Trace count failed (HTTP ${res.status})`);
    const count = (await res.json()).meta?.totalItems;
    if (count >= expected) return;
    await sleep(1000);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${expected} traces`);
}

try {
  execFileSync("k6", ["version"], { stdio: "inherit" });
} catch {
  console.error(
    "Install k6 and ensure k6 version works before running the suite.",
  );
  process.exit(1);
}
mkdirSync(dir, { recursive: true, mode: 0o700 });
console.log(`Report directory: ${dir}`);
let session;
try {
  session = await login();
  report.orgId = await create("organizations.create");
  save();
  report.projectId = await create("projects.create", { orgId: report.orgId });
  save();
  checkInterrupt();
  const key = await mutate("projectApiKeys.create", {
    projectId: report.projectId,
    note: name,
  });
  const auth = { PUBLIC_KEY: key.publicKey, SECRET_KEY: key.secretKey };
  const seed = await run(
    "smoke",
    "public-api.js",
    {
      WRITE_RPS: "1",
      READ_RPS: "0",
      DURATION: "1s",
      BATCH_SIZE: "20",
      SAMPLE_EVERY: "1",
    },
    auth,
  );
  if (!seed) throw new Error("No seed data accepted");
  await waitForTraces(auth, seed);
  const written = await run("public-api", "public-api.js", apiLoad, auth);
  if (written) await waitForTraces(auth, seed + written);
  await run("tracing", "run.js", pageLoad, {
    PROJECT_ID: report.projectId,
    LOADTEST_SESSION_COOKIE: session,
  });
} catch (error) {
  report.error = error.message;
  console.error(error.message);
  process.exitCode = 1;
} finally {
  try {
    await teardown();
    report.cleanup = "passed";
  } catch (error) {
    report.cleanup = "failed";
    report.cleanupError = error.message;
    console.error(
      `${error.message}. Check ${name}, org=${report.orgId}, project=${report.projectId}`,
    );
    process.exitCode = 1;
  }
  if (interrupted) process.exitCode = interrupted === "SIGINT" ? 130 : 143;
  report.status = process.exitCode ? "failed" : "passed";
  save();
  console.log(`Suite ${report.status}: ${dir}/summary.json`);
}
