import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { setImmediate } from "node:timers/promises";
import { DuckDBConnection } from "@duckdb/node-api";
import { it, expect, vi } from "vitest";
import type {
  BlobExportRow,
  BlobExportTable,
} from "../features/blobstorage/parquetSchema";
import {
  uploadParquetExport,
  type ParquetExportOptions,
} from "../features/blobstorage/uploadParquetExport";

const defaults: ParquetExportOptions = {
  maxRows: 10_000,
  targetBytes: 64 * 1024 * 1024,
  compression: "snappy",
  zstdLevel: 3,
};

const exportRows = [
  {
    id: "null-list",
    tags: null,
    latency: "-9223372036854775808",
    total_cost: "-12345678901234567890123456.789012345678",
    value: -0.25,
  },
  {
    id: "empty-list",
    tags: "[]",
    latency: "9223372036854775807",
    total_cost: "99999999999999999999999999.999999999999",
    value: 0,
  },
  {
    id: "list-with-null",
    tags: '["标签",null,""]',
    latency: "9007199254740993",
    total_cost: "0.000000000001",
    metadata: '[{"nested.value":9007199254740993}]',
    public: "1",
    prompt_version: 3,
    value: 1.5,
  },
  { id: "null-cost", tags: "[null]" },
].map((row, index) => {
  const time = `2026-11-15 01:02:03.${123 + index}`;
  return { project_id: "project", timestamp: time, start_time: time, ...row };
});

const parquetTest = it.extend<{
  dir: string;
  query: (sql: string, ...args: string[]) => Promise<Record<string, unknown>[]>;
}>({
  dir: async ({ task: _task }, use) => {
    const dir = await mkdtemp(join(tmpdir(), "litefuse-parquet-"));
    try {
      await use(dir);
    } finally {
      await rm(dir, { recursive: true });
    }
  },
  query: async ({ task: _task }, use) => {
    const connection = await DuckDBConnection.create();
    try {
      await use(async (sql, ...args) => {
        const result = await connection.runAndReadAll(sql, args);
        try {
          return result.getRowObjectsJson();
        } finally {
          result.closeSync();
        }
      });
    } finally {
      connection.closeSync();
    }
  },
});

async function encode(
  dest: string,
  table: BlobExportTable,
  rows: BlobExportRow[],
  options?: Partial<ParquetExportOptions>,
) {
  await uploadParquetExport(
    table,
    async function* () {
      yield* rows;
    },
    (stream) => pipeline(stream, createWriteStream(dest)),
    { ...defaults, ...options },
  );
  return dest;
}

const cases = [
  ["traces", ["input", "output", "metadata"]],
  [
    "observations",
    [
      "input",
      "output",
      "metadata",
      "model_parameters",
      "usage_details",
      "cost_details",
      "status_message",
    ],
  ],
  ["observations_v2", ["input", "output", "metadata", "status_message"]],
  ["scores", ["comment", "string_value"]],
] as const;

parquetTest.for(cases)(
  "mixes Snappy and ZSTD files for %s in DuckDB",
  async ([table], { dir, query }) => {
    const snappy = await encode(
      join(dir, "snappy.parquet"),
      table,
      exportRows,
      {
        maxRows: 2,
      },
    );
    const zstd = await encode(join(dir, "zstd.parquet"), table, exportRows, {
      maxRows: 2,
      compression: "zstd",
      zstdLevel: 6,
    });
    const empty = await encode(join(dir, "empty.parquet"), table, [], {
      compression: "zstd",
    });
    const schemaSql = "SELECT * EXCLUDE (file_name) FROM parquet_schema(?)";
    const schema = await query(schemaSql, snappy);
    const dataSql = "SELECT * FROM read_parquet(?) ORDER BY id";
    const snappyRows = await query(dataSql, snappy);
    expect(snappyRows.map((row) => row.id)).toEqual(
      exportRows.map((row) => row.id).sort(),
    );
    for (const file of [zstd, empty]) {
      expect(await query(schemaSql, file)).toEqual(schema);
    }
    expect(await query(dataSql, zstd)).toEqual(snappyRows);
    expect(await query(dataSql, empty)).toEqual([]);
    expect(
      await query(
        "SELECT DISTINCT compression FROM parquet_metadata(?)",
        snappy,
      ),
    ).toEqual([{ compression: "SNAPPY" }]);
    expect(
      await query("SELECT DISTINCT compression FROM parquet_metadata(?)", zstd),
    ).toEqual([{ compression: "ZSTD" }]);

    const timeColumn =
      table === "traces" || table === "scores" ? "timestamp" : "start_time";
    const mixed = await query(
      "SELECT * FROM read_parquet(?) WHERE " +
        timeColumn +
        " >= TIMESTAMP '2026-11-15 01:02:03.125' ORDER BY id",
      join(dir, "*.parquet"),
    );
    expect(mixed).toEqual(
      snappyRows
        .filter((row) => row.id === "list-with-null" || row.id === "null-cost")
        .flatMap((row) => [row, row]),
    );
  },
);

parquetTest.for(cases)(
  "keeps filter statistics and omits large text statistics for %s",
  async ([table, columns], { dir, query }) => {
    const payload = "large text ".repeat(8192);
    const values = Object.fromEntries(
      columns.map((column) => [
        column,
        column === "metadata" ? JSON.stringify([payload]) : payload,
      ]),
    );
    const time = new Date("2026-11-15T01:02:03.123Z");
    const id = "identifier-longer-than-sixteen-bytes";
    const file = await encode(join(dir, "stats.parquet"), table, [
      {
        ...values,
        id,
        project_id: "project",
        start_time: time,
        timestamp: time,
        session_id: "session",
      },
    ]);
    const stats = await query(
      "SELECT path_in_schema, stats_min_value, stats_max_value FROM parquet_metadata(?)",
      file,
    );
    for (const column of columns) {
      expect(
        stats.find((entry) => entry.path_in_schema === column),
      ).toMatchObject({
        stats_min_value: null,
        stats_max_value: null,
      });
    }
    const timeColumn =
      table === "traces" || table === "scores" ? "timestamp" : "start_time";
    expect(
      stats.find((entry) => entry.path_in_schema === timeColumn)
        ?.stats_min_value,
    ).toBeTruthy();
    expect(
      stats.find((entry) => entry.path_in_schema === "id")?.stats_min_value,
    ).toBe(id);
    if (table === "traces" || table === "observations_v2") {
      expect(
        stats.find((entry) => entry.path_in_schema === "session_id")
          ?.stats_max_value,
      ).toBe("session");
    }
    const [row] = await query("SELECT * FROM read_parquet(?)", file);
    expect(row).toMatchObject(
      Object.fromEntries(
        columns.map((column) => [
          column,
          column === "metadata" ? JSON.stringify(payload) : payload,
        ]),
      ),
    );
  },
);

parquetTest(
  "preserves exact signed costs and list nullability",
  async ({ dir, query }) => {
    const file = await encode(
      join(dir, "cost.parquet"),
      "observations_v2",
      exportRows,
      {
        compression: "zstd",
      },
    );
    expect(
      await query(
        "SELECT total_cost, latency, tags FROM read_parquet(?) ORDER BY start_time",
        file,
      ),
    ).toEqual(
      exportRows.map((row) => ({
        total_cost: row.total_cost ?? null,
        latency: row.latency ?? null,
        tags: row.tags === null ? null : JSON.parse(row.tags),
      })),
    );
    expect(
      await query(
        "SELECT stats_min_value, stats_max_value FROM parquet_metadata(?) WHERE path_in_schema = 'total_cost'",
        file,
      ),
    ).toEqual([{ stats_min_value: null, stats_max_value: null }]);
  },
);

parquetTest(
  "writes a latency that arrives as a number",
  async ({ dir, query }) => {
    // Doris returns milliseconds_diff() as a number, not as a string.
    const file = await encode(join(dir, "latency.parquet"), "observations_v2", [
      { ...exportRows[0], latency: 1234 },
    ]);
    expect(await query("SELECT latency FROM read_parquet(?)", file)).toEqual([
      { latency: "1234" },
    ]);
  },
);

parquetTest(
  "keeps a large compressible payload out of uncompressed metadata",
  async ({ dir, query }) => {
    const input = "x".repeat(1024 * 1024);
    const file = await encode(join(dir, "large.parquet"), "observations_v2", [
      { id: "large", start_time: new Date(), input },
    ]);
    expect((await stat(file)).size).toBeLessThan(input.length / 4);
    expect(await query("SELECT input FROM read_parquet(?)", file)).toEqual([
      { input },
    ]);
  },
);

parquetTest(
  "writes a multi-page group of 10,000 rows and flushes the remaining row",
  async ({ dir, query }) => {
    const start = new Date("2026-11-15T01:02:03.123Z");
    const rows = Array.from({ length: 10_001 }, (_, i) => ({
      id: String(i),
      start_time: start,
      trace_name: i + "-long-trace-name".repeat(9),
      tags: i % 2 ? '["tag",null]' : "[]",
    }));
    const file = await encode(
      join(dir, "multipage.parquet"),
      "observations_v2",
      rows,
    );
    expect(
      await query(
        "SELECT row_group_num_rows FROM parquet_metadata(?) WHERE path_in_schema = 'id' ORDER BY row_group_id",
        file,
      ),
    ).toEqual([{ row_group_num_rows: "10000" }, { row_group_num_rows: "1" }]);
    const [pageCount] = await query(
      "SELECT unnest(encoding_stats).count AS pages FROM parquet_metadata(?) WHERE path_in_schema = 'trace_name' AND row_group_id = 0",
      file,
    );
    expect(pageCount.pages).toBeGreaterThan(1);
    expect(await query("SELECT id, tags FROM read_parquet(?)", file)).toEqual(
      rows.map(({ id, tags }) => ({ id, tags: JSON.parse(tags) })),
    );
  },
);

parquetTest.for([
  [["small", "x".repeat(4096), "small"], 1024, [1, 1, 1]],
  [Array<string>(3).fill("x".repeat(3 * 1024 * 1024)), 8 * 1024 * 1024, [2, 1]],
] as const)(
  "groups rows by estimated input bytes",
  async ([inputs, targetBytes, sizes], { dir, query }) => {
    const rows = inputs.map((input, i) => ({
      id: String(i),
      start_time: new Date(),
      input,
    }));
    const file = await encode(
      join(dir, "groups.parquet"),
      "observations_v2",
      rows,
      {
        maxRows: 100,
        targetBytes,
      },
    );
    expect(
      await query(
        "SELECT row_group_num_rows FROM parquet_metadata(?) WHERE path_in_schema = 'id' ORDER BY row_group_id",
        file,
      ),
    ).toEqual(sizes.map((size) => ({ row_group_num_rows: String(size) })));
    expect(await query("SELECT id, input FROM read_parquet(?)", file)).toEqual(
      rows.map(({ id, input }) => ({ id, input })),
    );
  },
);

it.each([false, true])(
  "pauses row consumption while the upload is backpressured (fails: %s)",
  async (fails) => {
    const firstRow = Promise.withResolvers<void>();
    const failure = new Error("upload failed while waiting for drain");
    let pulled = 0;
    const upload = uploadParquetExport(
      "observations_v2",
      async function* () {
        for (let i = 0; i < 3; i++) {
          pulled++;
          firstRow.resolve();
          yield {
            id: String(i),
            start_time: new Date(),
            input: randomBytes(128 * 1024).toString("base64"),
          };
        }
      },
      async (stream) => {
        await firstRow.promise;
        await setImmediate();
        expect(pulled).toBe(1);
        if (fails) throw failure;
        for await (const chunk of stream) {
          expect(Buffer.isBuffer(chunk)).toBe(true);
        }
      },
      { ...defaults, maxRows: 1, compression: "zstd" },
    );
    if (fails) {
      await expect(upload).rejects.toBe(failure);
    } else {
      await upload;
    }
    expect(pulled).toBe(fails ? 1 : 3);
  },
);

it("gives the event loop a turn between row groups on a fast upload", async () => {
  const tick = vi.fn();
  await uploadParquetExport(
    "scores",
    async function* () {
      const pending = setImmediate().then(tick);
      yield { id: "first", project_id: "project", timestamp: new Date() };
      expect(tick).toHaveBeenCalledOnce();
      await pending;
      yield { id: "second", project_id: "project", timestamp: new Date() };
    },
    async (stream) => {
      for await (const _chunk of stream) {
        // Read immediately so the small groups do not fill the stream buffer.
      }
    },
    { ...defaults, maxRows: 1 },
  );
});

it("propagates a failed upload and aborts the row source", async () => {
  const failure = new Error("upload failed");
  const started = Promise.withResolvers<void>();
  let closed = false;
  await expect(
    uploadParquetExport(
      "scores",
      async function* (signal) {
        try {
          yield { id: "score", project_id: "project", timestamp: new Date() };
          started.resolve();
          if (!signal.aborted) await once(signal, "abort");
          signal.throwIfAborted();
        } finally {
          closed = true;
        }
      },
      async (stream) => {
        for await (const _chunk of stream) {
          await started.promise;
          throw failure;
        }
      },
      defaults,
    ),
  ).rejects.toBe(failure);
  expect(closed).toBe(true);
});

it("rejects the upload when the row source fails after emitting data", async () => {
  const failure = new Error("Doris stream failed");
  const uploadFinished = vi.fn();
  await expect(
    uploadParquetExport(
      "scores",
      async function* () {
        yield { id: "score", project_id: "project", timestamp: new Date() };
        throw failure;
      },
      async (stream) => {
        for await (const chunk of stream) {
          expect(Buffer.isBuffer(chunk)).toBe(true);
        }
        uploadFinished();
      },
      { ...defaults, maxRows: 1 },
    ),
  ).rejects.toBe(failure);
  expect(uploadFinished).not.toHaveBeenCalled();
});
