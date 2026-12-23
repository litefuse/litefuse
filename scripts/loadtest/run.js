// Litefuse web page load test — entrypoint.
//
// Selects one (or all) page module(s) via the PAGE env var, logs in once,
// discovers any ids the page's detail queries need, then replays every Doris
// read query that page fires — concurrently, like a real page load.
//
//   PAGE=tracing VUS=10 DURATION=1m k6 run scripts/loadtest/run.js
//   PAGE=all     VUS=20 DURATION=2m k6 run scripts/loadtest/run.js
//
// See lib/config.js for all env vars (BASE_URL, PROJECT_ID, EMAIL, PASSWORD, …).
import { sleep } from "k6";
import { PAGES } from "./pages/index.js";
import { login } from "./lib/auth.js";
import { makeTrends, runBatch } from "./lib/trpc.js";
import { VUS, DURATION, PAGE, SLEEP } from "./lib/config.js";

const selected = PAGE === "all" ? Object.values(PAGES) : [PAGES[PAGE]];
if (selected.some((p) => !p)) {
  throw new Error(
    `unknown PAGE='${PAGE}'. Known: ${Object.keys(PAGES).join(", ")}, or 'all'.`,
  );
}

const TRENDS = makeTrends(selected);

export const options = {
  scenarios: {
    reads: { executor: "constant-vus", vus: VUS, duration: DURATION },
  },
  thresholds: {
    checks: ["rate>0.99"],
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<2000"],
  },
  summaryTrendStats: ["avg", "p(50)", "p(90)", "p(95)", "p(99)", "max"],
};

export function setup() {
  // k6 includes setup data in --summary-export. Keep the suite session out of it.
  const cookie = __ENV.LOADTEST_SESSION_COOKIE ? undefined : login();
  const ids = {};
  for (const p of selected) {
    ids[p.name] = p.discover ? p.discover(cookie) : {};
    const d = ids[p.name] || {};
    if (
      __ENV.LOADTEST_SESSION_COOKIE &&
      p.name === "tracing" &&
      !d.traces?.length
    ) {
      throw new Error("No traces discovered in the temporary project");
    }
    console.log(
      `setup[${p.name}]: ${(d.traces || []).length} traces, ` +
        `${(d.observations || []).length} observations discovered`,
    );
  }
  return { cookie, ids };
}

export default function (data) {
  for (const p of selected) {
    runBatch(p.name, p.queries({ ids: data.ids[p.name] }), data.cookie, TRENDS);
  }
  sleep(SLEEP);
}
