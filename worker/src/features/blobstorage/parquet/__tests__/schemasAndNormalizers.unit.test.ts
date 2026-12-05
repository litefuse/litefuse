import { describe, it, expect } from "vitest";
import {
  Bool,
  Float64,
  Int32,
  Int64,
  List,
  TimestampMillisecond,
  Utf8,
} from "apache-arrow";
import {
  normalizeBoolean,
  normalizeFloat64,
  normalizeInt32,
  normalizeInt64,
  normalizeJsonString,
  normalizeString,
  normalizeStringList,
  normalizeTimestampMs,
} from "../normalizers";
import {
  BLOB_PARQUET_SCHEMAS,
  buildArrowTableFromBatch,
  pullNormalizedBatch,
} from "../schemas";

describe("Parquet Doris field normalizers", () => {
  it("normalizes null and undefined consistently to null", () => {
    for (const fn of [
      normalizeString,
      normalizeJsonString,
      normalizeBoolean,
      normalizeInt32,
      normalizeInt64,
      normalizeFloat64,
      normalizeTimestampMs,
      normalizeStringList,
    ]) {
      expect(fn(null)).toBeNull();
      expect(fn(undefined)).toBeNull();
    }
  });

  it("normalizes strings including 4-byte emoji UTF-8 characters", () => {
    expect(normalizeString("hello 🚀 世界")).toBe("hello 🚀 世界");
    expect(normalizeString(12345)).toBe("12345");
  });

  it("normalizes json_string from pre-parsed objects or raw strings", () => {
    expect(normalizeJsonString({ key: "val 🚀", nested: [1, 2] })).toBe(
      '{"key":"val 🚀","nested":[1,2]}',
    );
    expect(normalizeJsonString('{"already":"json"}')).toBe(
      '{"already":"json"}',
    );
    expect(normalizeJsonString("[<truncated>]")).toBe("[<truncated>]");
  });

  it("normalizes mysql2 boolean 0/1 and native booleans", () => {
    expect(normalizeBoolean(1)).toBe(true);
    expect(normalizeBoolean(0)).toBe(false);
    expect(normalizeBoolean(true)).toBe(true);
    expect(normalizeBoolean(false)).toBe(false);
  });

  it("normalizes int32, int64, and high-precision float64 decimal strings", () => {
    expect(normalizeInt32("42")).toBe(42);
    expect(normalizeInt32(7)).toBe(7);
    expect(normalizeInt64("9007199254740993")).toBe(9007199254740993n);
    expect(normalizeInt64(123)).toBe(123n);
    expect(normalizeFloat64("0.000123456789")).toBeCloseTo(0.000123456789, 12);
    expect(normalizeFloat64(0.95)).toBe(0.95);
  });

  it("normalizes Date objects and Doris UTC datetime strings to UTC epoch ms", () => {
    const dt = new Date("2026-12-01T08:30:00.123Z");
    expect(normalizeTimestampMs(dt)).toBe(dt.getTime());
    expect(normalizeTimestampMs("2026-12-01 08:30:00.123")).toBe(dt.getTime());
    expect(normalizeTimestampMs("2026-12-01T08:30:00.123Z")).toBe(dt.getTime());
  });

  it("normalizes string_list from string arrays or JSON array strings", () => {
    expect(normalizeStringList(["tag-a", "tag-🚀"])).toEqual([
      "tag-a",
      "tag-🚀",
    ]);
    expect(normalizeStringList('["prod","canary"]')).toEqual([
      "prod",
      "canary",
    ]);
    expect(normalizeStringList("[]")).toEqual([]);
  });
});

describe("Static Arrow schemas for Blob Storage Parquet exports", () => {
  it("declares exact column counts, types, and nullability for all 4 tables", () => {
    const tracesFields = BLOB_PARQUET_SCHEMAS.traces.arrowSchema.fields;
    expect(tracesFields).toHaveLength(15);
    expect(tracesFields.map((f) => [f.name, f.nullable])).toEqual([
      ["id", false],
      ["timestamp", false],
      ["name", true],
      ["environment", true],
      ["project_id", false],
      ["metadata", true],
      ["user_id", true],
      ["session_id", true],
      ["release", true],
      ["version", true],
      ["public", true],
      ["bookmarked", true],
      ["tags", true],
      ["input", true],
      ["output", true],
    ]);
    expect(tracesFields[1].type).toBeInstanceOf(TimestampMillisecond);
    expect(tracesFields[10].type).toBeInstanceOf(Bool);
    expect(tracesFields[12].type).toBeInstanceOf(List);

    const obsFields = BLOB_PARQUET_SCHEMAS.observations.arrowSchema.fields;
    expect(obsFields).toHaveLength(22);
    expect(obsFields[0].nullable).toBe(false); // id
    expect(obsFields[2].nullable).toBe(false); // project_id
    expect(obsFields[6].nullable).toBe(false); // start_time
    expect(obsFields[6].type).toBeInstanceOf(TimestampMillisecond);
    expect(obsFields[21].type).toBeInstanceOf(Int32); // prompt_version

    const scoreFields = BLOB_PARQUET_SCHEMAS.scores.arrowSchema.fields;
    expect(scoreFields).toHaveLength(12);
    expect(scoreFields[0].nullable).toBe(false); // id
    expect(scoreFields[2].nullable).toBe(false); // project_id
    expect(scoreFields[7].type).toBeInstanceOf(Float64); // value

    const eventFields = BLOB_PARQUET_SCHEMAS.observations_v2.arrowSchema.fields;
    expect(eventFields).toHaveLength(25);
    expect(eventFields[0].nullable).toBe(false); // id
    expect(eventFields[17].nullable).toBe(false); // start_time
    expect(eventFields[9].type).toBeInstanceOf(List); // tags
    expect(eventFields[12].type).toBeInstanceOf(Float64); // total_cost
    expect(eventFields[13].type).toBeInstanceOf(Int64); // latency
    expect(eventFields[21].type).toBeInstanceOf(Int32); // prompt_version
    expect(eventFields[24].type).toBeInstanceOf(Utf8); // event_version
  });

  it("builds valid 0-row and non-empty Arrow Tables preserving schema", async () => {
    const emptyGen = (async function* () {})();
    const emptyBatch = await pullNormalizedBatch(
      emptyGen,
      BLOB_PARQUET_SCHEMAS.scores,
      5_000,
      16 * 1024 * 1024,
    );
    expect(emptyBatch.count).toBe(0);
    const emptyTable = buildArrowTableFromBatch(
      BLOB_PARQUET_SCHEMAS.scores,
      emptyBatch,
    );
    expect(emptyTable.numRows).toBe(0);
    expect(emptyTable.schema.fields).toHaveLength(12);

    const rowGen = (async function* () {
      yield {
        id: "sc-1",
        timestamp: "2026-12-01 10:00:00.000",
        project_id: "proj-1",
        environment: "default",
        trace_id: "tr-1",
        observation_id: null,
        name: "accuracy",
        value: "0.95",
        source: "API",
        comment: "looks good 🚀",
        data_type: "NUMERIC",
        string_value: null,
      };
    })();
    const batch = await pullNormalizedBatch(
      rowGen,
      BLOB_PARQUET_SCHEMAS.scores,
      5_000,
      16 * 1024 * 1024,
    );
    const table = buildArrowTableFromBatch(BLOB_PARQUET_SCHEMAS.scores, batch);
    expect(table.numRows).toBe(1);
    const row = table.get(0)?.toJSON();
    expect(row?.id).toBe("sc-1");
    expect(row?.value).toBe(0.95);
    expect(row?.comment).toBe("looks good 🚀");
    expect(row?.observation_id).toBeNull();
  });

  it("splits batches on both 5,000-row threshold and 16 MiB byte threshold", async () => {
    async function* makeRows(count: number, textSize: number) {
      const payload = "x".repeat(textSize);
      for (let i = 0; i < count; i++) {
        yield {
          id: `id-${i}`,
          timestamp: new Date(1700000000000 + i),
          name: payload,
          environment: "default",
          project_id: "p1",
          metadata: null,
          user_id: null,
          session_id: null,
          release: null,
          version: null,
          public: 0,
          bookmarked: 1,
          tags: [],
          input: null,
          output: null,
        };
      }
    }

    // 5,001 small rows -> [5000, 1]
    const genRows = makeRows(5_001, 10);
    const iter1 = genRows[Symbol.asyncIterator]();
    const b1 = await pullNormalizedBatch(
      iter1,
      BLOB_PARQUET_SCHEMAS.traces,
      5_000,
      16 * 1024 * 1024,
    );
    const b2 = await pullNormalizedBatch(
      iter1,
      BLOB_PARQUET_SCHEMAS.traces,
      5_000,
      16 * 1024 * 1024,
    );
    expect(b1.count).toBe(5_000);
    expect(b2.count).toBe(1);

    // 3 large rows (9 MiB each) -> hits 16 MiB threshold at 2 rows -> [2, 1]
    const genBytes = makeRows(3, 9 * 1024 * 1024);
    const iter2 = genBytes[Symbol.asyncIterator]();
    const lb1 = await pullNormalizedBatch(
      iter2,
      BLOB_PARQUET_SCHEMAS.traces,
      5_000,
      16 * 1024 * 1024,
    );
    const lb2 = await pullNormalizedBatch(
      iter2,
      BLOB_PARQUET_SCHEMAS.traces,
      5_000,
      16 * 1024 * 1024,
    );
    expect(lb1.count).toBe(2);
    expect(lb2.count).toBe(1);
  });
});
