import { describe, expect, it } from "vitest";
import { tableFromIPC } from "apache-arrow";
import * as wasm from "parquet-wasm/node";
import { createBlobStorageParquetStream } from "../createParquetExportStream";
import { BLOB_PARQUET_SCHEMAS, type BlobExportTable } from "../schemas";

async function collectStreamBuffers(
  stream: NodeJS.ReadableStream,
): Promise<{ chunks: Buffer[]; full: Buffer }> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    expect(Buffer.isBuffer(chunk)).toBe(true);
    chunks.push(chunk as Buffer);
  }
  return { chunks, full: Buffer.concat(chunks) };
}

function assertParquetMagic(buf: Buffer) {
  expect(buf.byteLength).toBeGreaterThan(8);
  expect(buf.subarray(0, 4).toString("ascii")).toBe("PAR1");
  expect(buf.subarray(buf.byteLength - 4).toString("ascii")).toBe("PAR1");
}

describe("createBlobStorageParquetStream", () => {
  it("streams >50,000 rows across multiple Row Groups with Snappy and lossless decoding", async () => {
    const totalRows = 55_000;
    const baseMs = 1_733_000_000_000;

    async function* generateTraces() {
      for (let i = 0; i < totalRows; i++) {
        yield {
          id: `trace-${i}`,
          timestamp: new Date(baseMs + i),
          name: `trace-name-${i % 10}`,
          environment: "production",
          project_id: "proj-test",
          metadata: { idx: i, note: "中文 🚀" },
          user_id: i % 2 === 0 ? `user-${i}` : null,
          session_id: null,
          release: "v1.0.0",
          version: "1",
          public: i % 3 === 0 ? 1 : 0,
          bookmarked: i % 5 === 0 ? 1 : 0,
          tags: i % 2 === 0 ? ["alpha", "🚀"] : [],
          input: `{"prompt":"row-${i}"}`,
          output: `{"answer":"ok-${i}"}`,
        };
      }
    }

    const stream = createBlobStorageParquetStream(generateTraces(), "traces", {
      compressed: true,
    });
    const { full } = await collectStreamBuffers(stream);

    assertParquetMagic(full);

    const meta = wasm.readMetadata(full);
    try {
      expect(meta.fileMetadata().numRows()).toBe(totalRows);
      expect(meta.numRowGroups()).toBeGreaterThanOrEqual(2);
      expect(meta.rowGroup(0).column(0).compression()).toBe(
        wasm.Compression.SNAPPY,
      );
    } finally {
      meta.free();
    }

    const wasmTable = wasm.readParquet(full);
    const arrowTable = tableFromIPC(wasmTable.intoIPCStream());
    expect(arrowTable.numRows).toBe(totalRows);
    expect(arrowTable.schema.fields).toHaveLength(15);

    const first = arrowTable.get(0)?.toJSON();
    expect(first?.id).toBe("trace-0");
    expect(first?.timestamp).toBe(baseMs);
    expect(first?.public).toBe(true);
    expect(first?.bookmarked).toBe(true);
    expect(JSON.parse(first?.metadata as string)).toEqual({
      idx: 0,
      note: "中文 🚀",
    });
    expect(first?.tags.toArray()).toEqual(["alpha", "🚀"]);

    const boundary = arrowTable.get(50_000)?.toJSON();
    expect(boundary?.id).toBe("trace-50000");
    expect(boundary?.timestamp).toBe(baseMs + 50_000);

    const last = arrowTable.get(totalRows - 1)?.toJSON();
    expect(last?.id).toBe(`trace-${totalRows - 1}`);
  });

  it("produces valid 0-row Parquet files with full schema for all 4 tables", async () => {
    const tables: BlobExportTable[] = [
      "traces",
      "observations",
      "scores",
      "observations_v2",
    ];

    for (const table of tables) {
      const emptyGen = (async function* () {})();
      const stream = createBlobStorageParquetStream(emptyGen, table);
      const { full } = await collectStreamBuffers(stream);

      assertParquetMagic(full);

      const meta = wasm.readMetadata(full);
      try {
        expect(meta.fileMetadata().numRows()).toBe(0);
      } finally {
        meta.free();
      }

      const arrowTable = tableFromIPC(wasm.readParquet(full).intoIPCStream());
      expect(arrowTable.numRows).toBe(0);
      expect(arrowTable.schema.fields.map((f) => f.name)).toEqual(
        BLOB_PARQUET_SCHEMAS[table].columns.map((c) => c.name),
      );
    }
  });

  it("toggles between Snappy compression and Uncompressed", async () => {
    const rows = Array.from({ length: 1_000 }, (_, i) => ({
      id: `score-${i}`,
      timestamp: new Date(1_733_000_000_000 + i * 1000),
      project_id: "proj-comp",
      environment: "default",
      trace_id: "repeated-trace-id-for-compression-ratio-check",
      observation_id: "repeated-observation-id-for-compression-ratio-check",
      name: "quality",
      value: 0.95,
      source: "API",
      comment: "repeated repetitive comment text ".repeat(5),
      data_type: "NUMERIC",
      string_value: null,
    }));

    const makeGen = () =>
      (async function* () {
        for (const r of rows) yield r;
      })();

    const compressedRes = await collectStreamBuffers(
      createBlobStorageParquetStream(makeGen(), "scores", { compressed: true }),
    );
    const uncompressedRes = await collectStreamBuffers(
      createBlobStorageParquetStream(makeGen(), "scores", {
        compressed: false,
      }),
    );

    expect(compressedRes.full.byteLength).toBeLessThan(
      uncompressedRes.full.byteLength,
    );

    const metaComp = wasm.readMetadata(compressedRes.full);
    const metaUncomp = wasm.readMetadata(uncompressedRes.full);
    try {
      expect(metaComp.rowGroup(0).column(0).compression()).toBe(
        wasm.Compression.SNAPPY,
      );
      expect(metaUncomp.rowGroup(0).column(0).compression()).toBe(
        wasm.Compression.UNCOMPRESSED,
      );
    } finally {
      metaComp.free();
      metaUncomp.free();
    }
  });

  it("closes upstream AsyncGenerator cleanly when consumer destroys the stream mid-flight", async () => {
    let cleanedUp = false;
    let yielded = 0;

    async function* slowGenerator() {
      // Unique ~256 KiB strings per row with maxRowGroupBytes=1 MiB so Row Group 1
      // flushes chunks quickly (<20ms) and triggers stream.destroy() mid-flight.
      try {
        while (true) {
          yielded++;
          yield {
            id: `sc-${yielded}`,
            timestamp: new Date(),
            project_id: "proj-abort",
            environment: "default",
            trace_id: "tr-1",
            observation_id: null,
            name: "n",
            value: yielded,
            source: "API",
            comment: `${yielded}-`.padEnd(
              256 * 1024,
              String.fromCharCode(65 + (yielded % 26)),
            ),
            data_type: "NUMERIC",
            string_value: null,
          };
          await new Promise((r) => setTimeout(r, 1));
        }
      } finally {
        cleanedUp = true;
      }
    }

    const stream = createBlobStorageParquetStream(slowGenerator(), "scores", {
      compressed: false,
      maxRowGroupBytes: 1024 * 1024,
    });
    await new Promise<void>((resolve) => {
      let destroyed = false;
      stream.on("data", () => {
        if (!destroyed) {
          destroyed = true;
          stream.destroy(new Error("abort"));
        }
      });
      stream.on("error", () => {
        resolve();
      });
      stream.on("close", () => {
        resolve();
      });
    });

    // Give async finally block a tick to complete
    await new Promise((r) => setTimeout(r, 50));
    expect(cleanedUp).toBe(true);
  });
});
