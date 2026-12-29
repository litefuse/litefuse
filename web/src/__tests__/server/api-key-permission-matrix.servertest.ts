/** @jest-environment node */

import fs from "node:fs";
import path from "node:path";
import { authorizeApiKeyAction } from "@langfuse/shared/src/server";
import { type ProjectScope } from "@/src/features/rbac/constants/projectAccessRights";

// Capture each route's config instead of building the real handler.
jest.mock(
  "@/src/features/public-api/server/createAuthedProjectAPIRoute",
  () => ({
    __esModule: true,
    createAuthedProjectAPIRoute: (routeConfig: unknown) =>
      Object.assign(async () => undefined, { routeConfig }),
    verifyAuth: jest.fn(),
  }),
);
jest.mock("@/src/features/public-api/server/withMiddlewares", () => ({
  __esModule: true,
  withMiddlewares: (handlers: unknown) =>
    Object.assign(async () => undefined, { handlers }),
}));

type Row = {
  route: string;
  method: string;
  action: ProjectScope;
  ingestionKey: "allow" | "deny";
  viewerKey: "allow" | "deny";
};

const allowIngestion = (
  route: string,
  method: string,
  action: ProjectScope,
): Row => ({ route, method, action, ingestionKey: "allow", viewerKey: "deny" });
const read = (route: string, action: ProjectScope): Row => ({
  route,
  method: "GET",
  action,
  ingestionKey: "deny",
  viewerKey: "allow",
});
const write = (route: string, method: string, action: ProjectScope): Row => ({
  route,
  method,
  action,
  ingestionKey: "deny",
  viewerKey: "deny",
});

// The interface permission matrix from the design doc, one row per handler.
const matrix: Row[] = [
  allowIngestion("otel/v1/traces/index.ts", "POST", "traces:create"),
  allowIngestion("otel/v1/metrics/index.ts", "POST", "traces:create"),
  allowIngestion("media/index.ts", "POST", "media:create"),
  allowIngestion("media/[mediaId].ts", "PATCH", "media:create"),
  allowIngestion("scores/index.ts", "POST", "scores:save"),
  allowIngestion("traces/index.ts", "POST", "traces:create"),
  allowIngestion("events.ts", "POST", "traces:create"),
  allowIngestion("generations.ts", "POST", "traces:create"),
  allowIngestion("generations.ts", "PATCH", "traces:create"),
  allowIngestion("spans.ts", "POST", "traces:create"),
  allowIngestion("spans.ts", "PATCH", "traces:create"),

  read("traces/index.ts", "traces:read"),
  read("traces/[traceId].ts", "traces:read"),
  read("observations/index.ts", "traces:read"),
  read("observations/[observationId].ts", "traces:read"),
  read("v2/observations/index.ts", "traces:read"),
  read("sessions/index.ts", "sessions:read"),
  read("sessions/[sessionId].ts", "sessions:read"),
  read("scores/index.ts", "scores:read"),
  read("scores/[scoreId].ts", "scores:read"),
  read("v2/scores/index.ts", "scores:read"),
  read("v2/scores/[scoreId].ts", "scores:read"),
  read("metrics/index.ts", "metrics:read"),
  read("metrics/daily.ts", "metrics:read"),
  read("v2/metrics.ts", "metrics:read"),
  read("media/[mediaId].ts", "media:read"),
  read("models/index.ts", "models:read"),
  read("models/[modelId]/index.ts", "models:read"),
  read("datasets.ts", "datasets:read"),
  read("datasets/[name]/index.ts", "datasets:read"),
  read("datasets/[name]/runs/index.ts", "datasets:read"),
  read("datasets/[name]/runs/[runName].ts", "datasets:read"),
  read("v2/datasets/index.ts", "datasets:read"),
  read("v2/datasets/[datasetName]/index.ts", "datasets:read"),
  read("dataset-items/index.ts", "datasets:read"),
  read("dataset-items/[datasetItemId].ts", "datasets:read"),
  read("dataset-run-items.ts", "datasets:read"),
  read("comments/index.ts", "comments:read"),
  read("comments/[commentId].ts", "comments:read"),
  read("score-configs/index.ts", "scoreConfigs:read"),
  read("score-configs/[configId].ts", "scoreConfigs:read"),
  read("annotation-queues/index.ts", "annotationQueues:read"),
  read("annotation-queues/[queueId].ts", "annotationQueues:read"),
  read("annotation-queues/[queueId]/items/index.ts", "annotationQueues:read"),
  read(
    "annotation-queues/[queueId]/items/[itemId].ts",
    "annotationQueues:read",
  ),
  read("llm-connections/index.ts", "llmApiKeys:read"),

  write("traces/index.ts", "DELETE", "traces:delete"),
  write("traces/[traceId].ts", "DELETE", "traces:delete"),
  write("scores/[scoreId].ts", "DELETE", "scores:CUD"),
  write("models/index.ts", "POST", "models:CUD"),
  write("models/[modelId]/index.ts", "DELETE", "models:CUD"),
  write("datasets.ts", "POST", "datasets:CUD"),
  write("v2/datasets/index.ts", "POST", "datasets:CUD"),
  write("datasets/[name]/runs/[runName].ts", "DELETE", "datasets:CUD"),
  write("dataset-items/index.ts", "POST", "datasets:CUD"),
  write("dataset-items/[datasetItemId].ts", "DELETE", "datasets:CUD"),
  write("dataset-run-items.ts", "POST", "datasets:CUD"),
  write("comments/index.ts", "POST", "comments:CUD"),
  write("score-configs/index.ts", "POST", "scoreConfigs:CUD"),
  write("score-configs/[configId].ts", "PATCH", "scoreConfigs:CUD"),
  write("annotation-queues/index.ts", "POST", "annotationQueues:CUD"),
  write(
    "annotation-queues/[queueId]/items/index.ts",
    "POST",
    "annotationQueues:CUD",
  ),
  write(
    "annotation-queues/[queueId]/items/[itemId].ts",
    "PATCH",
    "annotationQueues:CUD",
  ),
  write(
    "annotation-queues/[queueId]/items/[itemId].ts",
    "DELETE",
    "annotationQueues:CUD",
  ),
  write(
    "annotation-queues/[queueId]/assignments.ts",
    "POST",
    "annotationQueueAssignments:CUD",
  ),
  write(
    "annotation-queues/[queueId]/assignments.ts",
    "DELETE",
    "annotationQueueAssignments:CUD",
  ),
  write("llm-connections/index.ts", "PUT", "llmApiKeys:create"),
  write(
    "v2/prompts/[promptName]/versions/[promptVersion].ts",
    "PATCH",
    "prompts:CUD",
  ),
];

const publicApiDir = path.join(__dirname, "../../pages/api/public");

const listRouteFiles = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) return listRouteFiles(fullPath);
    return entry.name.endsWith(".ts") ? [fullPath] : [];
  });

// Public modules that do not use createAuthedProjectAPIRoute. Each must reject
// INGESTION and VIEWER keys or authorize them explicitly before it is listed.
const handRolledRoutes = [
  // No API key auth.
  "health.ts",
  "ready.ts",
  "otel/otlp-proto/generated/root.ts",
  "slack/install/index.ts",
  "slack/oauth/index.ts",
  // Per-event or per-action authorization.
  "ingestion.ts",
  "projects/index.ts",
  "prompts.ts",
  "v2/prompts/index.ts",
  "v2/prompts/[promptName]/index.ts",
  // Requires accessLevel "project", which only FULL keys have.
  "mcp/index.ts",
  // Organization keys only.
  "integrations/blob-storage/index.ts",
  "integrations/blob-storage/[id].ts",
  "organizations/apiKeys/index.ts",
  "organizations/memberships/index.ts",
  "organizations/projects/index.ts",
  "projects/[projectId]/index.ts",
  "projects/[projectId]/apiKeys/index.ts",
  "projects/[projectId]/apiKeys/[apiKeyId].ts",
  "projects/[projectId]/memberships/index.ts",
  "scim/ResourceTypes.ts",
  "scim/ResourceTypes/[id].ts",
  "scim/Schemas.ts",
  "scim/Schemas/[id].ts",
  "scim/ServiceProviderConfig.ts",
  "scim/Users/index.ts",
  "scim/Users/[id].ts",
];

type DeclaredRoute = { route: string; method: string; action: ProjectScope };

const loadRoutes = async () => {
  const declared: DeclaredRoute[] = [];
  const handRolled: string[] = [];
  for (const file of listRouteFiles(publicApiDir)) {
    const route = path.relative(publicApiDir, file);
    const mod = await import(file);
    const handlers: Record<string, { routeConfig?: { action: ProjectScope } }> =
      mod.default?.handlers ?? {};
    let usesWrapper = false;
    for (const [method, handler] of Object.entries(handlers)) {
      if (!handler.routeConfig) continue;
      usesWrapper = true;
      declared.push({ route, method, action: handler.routeConfig.action });
    }
    if (!usesWrapper) handRolled.push(route);
  }
  return { declared, handRolled };
};

const key = (r: { route: string; method: string }) => `${r.method} ${r.route}`;

const isAllowed = (
  accessLevel: "project" | "ingestion" | "viewer",
  action: ProjectScope,
) =>
  authorizeApiKeyAction({
    principal: { accessLevel, projectId: "p" },
    action,
    resource: { projectId: "p" },
  }).allowed;

describe("public API permission matrix", () => {
  let declared: DeclaredRoute[];
  let handRolled: string[];

  beforeAll(async () => {
    ({ declared, handRolled } = await loadRoutes());
  }, 120_000);

  it("lists every public route that authorizes API keys itself", () => {
    expect(handRolled.sort()).toEqual([...handRolledRoutes].sort());
  });

  it("lists every project API handler in the matrix", () => {
    expect(declared.map(key).sort()).toEqual(matrix.map(key).sort());
  });

  it.each(matrix.map((row) => [key(row), row] as const))(
    "%s declares the action from the matrix",
    (_name, row) => {
      const route = declared.find((d) => key(d) === key(row));
      expect(route?.action).toBe(row.action);
    },
  );

  it.each(matrix.map((row) => [key(row), row] as const))(
    "%s is allowed for FULL keys and follows the matrix for new keys",
    (_name, row) => {
      expect({
        full: isAllowed("project", row.action),
        ingestion: isAllowed("ingestion", row.action),
        viewer: isAllowed("viewer", row.action),
      }).toEqual({
        full: true,
        ingestion: row.ingestionKey === "allow",
        viewer: row.viewerKey === "allow",
      });
    },
  );

  it("only declares read actions on GET handlers", () => {
    const nonReadGets = declared.filter(
      (d) => d.method === "GET" && !d.action.endsWith(":read"),
    );
    expect(nonReadGets).toEqual([]);
  });
});
