import { beforeEach, describe, expect, it, vi } from "vitest";

const { queryDoris } = vi.hoisted(() => ({ queryDoris: vi.fn() }));

vi.mock("../../../db", () => ({ prisma: {} }));
vi.mock("../doris", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../doris")>()),
  queryDoris,
}));

import {
  getTracesByIds,
  getTracesGroupedBySessionId,
  getTracesGroupedByTags,
  getTracesGroupedByUsers,
} from "../traces";
import {
  getTracesTable,
  getTracesTableMetrics,
} from "../../services/traces-ui-table-service";

const projectId = "project1";
const from = new Date("2026-01-01T00:00:00.000Z");
const timeFilter = {
  column: "timestamp",
  type: "datetime" as const,
  operator: ">=" as const,
  value: from,
};
const idFilter = (count: number) => ({
  column: "id",
  type: "stringOptions" as const,
  operator: "any of" as const,
  value: Array.from({ length: count }, (_, i) => `trace-${i}`),
});
const lastQuery = () =>
  (queryDoris.mock.lastCall![0].query as string).replace(/\s+/g, " ").trim();

describe("traces list Doris queries", () => {
  beforeEach(() => {
    queryDoris.mockReset();
    queryDoris.mockResolvedValue([]);
  });

  it.each(["ASC", "DESC"] as const)(
    "sorts trace rows by the raw start_time (%s)",
    async (order) => {
      await getTracesTable({
        projectId,
        filter: [timeFilter],
        orderBy: { column: "timestamp", order },
        limit: 50,
        page: 0,
      });

      expect(lastQuery()).toContain(
        `ORDER BY start_time ${order}, created_at DESC`,
      );
    },
  );

  it("reads the base table when looking up metrics for a page of traces", async () => {
    await getTracesTableMetrics({
      projectId,
      filter: [timeFilter, idFilter(1024)],
    });

    expect(lastQuery()).toMatch(
      /^SELECT \/\*\+ SET_VAR\(enable_materialized_view_rewrite=false, max_scan_key_num=1024\) \*\/ trace_id AS id/,
    );
  });

  it("keeps the rollup for metrics lookups above the scan key limit", async () => {
    await getTracesTableMetrics({
      projectId,
      filter: [timeFilter, idFilter(1025)],
    });

    expect(lastQuery()).toMatch(/^SELECT trace_id AS id/);
  });

  it("raises the scan key limit for trace lookups by id", async () => {
    await getTracesByIds(["a", "b"], projectId, from, { excludeFullIO: true });

    expect(lastQuery()).toMatch(
      /^SELECT \/\*\+ SET_VAR\(max_scan_key_num=1024\) \*\/ id, project_id/,
    );
  });

  it("breaks ties between users before applying the page offset", async () => {
    await getTracesGroupedByUsers(projectId, [], undefined, 10, 10);

    expect(lastQuery()).toContain("ORDER BY count DESC, user ASC LIMIT");
  });

  it("skips traces without tags in the tag options", async () => {
    await getTracesGroupedByTags({ projectId, filter: [] });

    expect(lastQuery()).toContain("AND t.tags IS NOT NULL");
  });

  it.each([
    ["user_id", () => getTracesGroupedByUsers(projectId, [])],
    ["session_id", () => getTracesGroupedBySessionId(projectId, [])],
  ])("filters empty %s values on the stored column", async (column, run) => {
    await run();

    expect(lastQuery()).toContain(
      `FROM traces_scalar_project1 WHERE ${column} IS NOT NULL AND ${column} != '' ) t`,
    );
  });
});
