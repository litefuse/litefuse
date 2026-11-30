import { once } from "node:events";
import { PassThrough, type Readable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { constants, zstdCompressSync } from "node:zlib";
import {
  type BlobExportRow,
  type BlobExportTable,
  parquetColumns,
  parquetSchema,
} from "./parquetSchema";

export type ParquetExportOptions = {
  maxRows: number;
  targetBytes: number;
  compression: "snappy" | "zstd";
  zstdLevel: number;
};

export async function uploadParquetExport(
  table: BlobExportTable,
  readRows: (signal: AbortSignal) => AsyncIterable<BlobExportRow>,
  upload: (stream: Readable) => Promise<void>,
  { maxRows, targetBytes, compression, zstdLevel }: ParquetExportOptions,
) {
  const output = new PassThrough();
  const controller = new AbortController();
  const { signal } = controller;
  // An upload can fail before it starts consuming the stream.
  output.on("error", () => {});

  const producer = (async () => {
    const { ByteWriter, ParquetWriter } = await import("hyparquet-writer");
    const sink = new ByteWriter();
    const writer = new ParquetWriter({
      writer: sink,
      schema: parquetSchema(table),
      codec: compression === "zstd" ? "ZSTD" : "SNAPPY",
      compressors: {
        ZSTD: (bytes) =>
          zstdCompressSync(bytes, {
            params: { [constants.ZSTD_c_compressionLevel]: zstdLevel },
          }),
      },
      statisticsTruncateLength: Infinity,
    });

    async function flushOutput() {
      signal.throwIfAborted();
      const { buffer, byteOffset, byteLength } = sink.getBytes();
      // The stream may still reference these bytes after write returns. Keep the
      // file offset, but give the next group separate backing storage.
      sink.buffer = new ArrayBuffer(1024);
      sink.view = new DataView(sink.buffer);
      sink.index = 0;
      if (!output.write(Buffer.from(buffer, byteOffset, byteLength))) {
        await once(output, "drain", { signal });
      }
    }

    await flushOutput();
    let group: BlobExportRow[] = [];
    let groupBytes = 0;

    async function flushGroup() {
      signal.throwIfAborted();
      await writer.write({
        columnData: parquetColumns(table, group),
        rowGroupSize: group.length,
      });
      group = [];
      groupBytes = 0;
      await flushOutput();
      // Encoding is synchronous, even when the upload drains immediately.
      await setImmediate(undefined, { signal });
    }

    for await (const row of readRows(signal)) {
      signal.throwIfAborted();
      const bytes = Object.values(row).reduce<number>(
        (size, value) =>
          size + (typeof value === "string" ? Buffer.byteLength(value) : 8),
        0,
      );
      if (group.length > 0 && groupBytes + bytes > targetBytes) {
        await flushGroup();
      }
      group.push(row);
      groupBytes += bytes;
      if (group.length >= maxRows || groupBytes >= targetBytes) {
        await flushGroup();
      }
    }
    if (group.length > 0) await flushGroup();
    signal.throwIfAborted();
    await writer.finish();
    await flushOutput();
    output.end();
  })();
  const consumer = Promise.resolve().then(() => upload(output));

  try {
    await Promise.all([producer, consumer]);
  } catch (error) {
    const cause = error instanceof Error ? error : new Error(String(error));
    controller.abort(cause);
    output.destroy(cause);
    await Promise.allSettled([producer, consumer]);
    throw error;
  }
}
