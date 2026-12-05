import { Readable } from "stream";
import { tableToIPC } from "apache-arrow";
import { getInitializedParquetWasm } from "./wasmInit";
import {
  BLOB_PARQUET_SCHEMAS,
  type BlobExportTable,
  type NormalizedColumnBatch,
  buildArrowTableFromBatch,
  pullNormalizedBatch,
} from "./schemas";

const BATCH_ROW_LIMIT = 5_000;
const BATCH_BYTE_LIMIT = 16 * 1024 * 1024; // 16 MiB
const DEFAULT_ROW_GROUP_SIZE = 50_000;
const DEFAULT_ROW_GROUP_BYTES = 32 * 1024 * 1024; // 32 MiB

export interface ParquetExportStreamOptions {
  compressed?: boolean;
  maxRowGroupSize?: number;
  maxRowGroupBytes?: number;
}

export function createBlobStorageParquetStream(
  source: AsyncIterable<Record<string, unknown>>,
  table: BlobExportTable,
  options: ParquetExportStreamOptions = {},
): Readable {
  const tableSpec = BLOB_PARQUET_SCHEMAS[table];
  const useSnappy = options.compressed ?? true;
  const maxRowGroupSize = options.maxRowGroupSize ?? DEFAULT_ROW_GROUP_SIZE;
  const maxRowGroupBytes = options.maxRowGroupBytes ?? DEFAULT_ROW_GROUP_BYTES;

  const iterator = source[Symbol.asyncIterator]();
  let aborted = false;
  let iteratorClosed = false;
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  const closeIteratorOnce = async () => {
    if (iteratorClosed) return;
    iteratorClosed = true;
    await iterator.return?.(undefined);
  };

  const nodeStream = Readable.from(
    (async function* () {
      const wasm = await getInitializedParquetWasm();

      const buildWriterProps = () =>
        new wasm.WriterPropertiesBuilder()
          .setCompression(
            useSnappy ? wasm.Compression.SNAPPY : wasm.Compression.UNCOMPRESSED,
          )
          .setMaxRowGroupSize(maxRowGroupSize)
          .setMaxRowGroupBytes(maxRowGroupBytes)
          .setWriterVersion(wasm.WriterVersion.V1)
          .build();

      try {
        // Pre-pull the first batch to distinguish an empty 0-row window from a non-empty stream.
        const firstBatch = await pullNormalizedBatch(
          iterator,
          tableSpec,
          BATCH_ROW_LIMIT,
          BATCH_BYTE_LIMIT,
          () => aborted,
        );
        if (aborted) return;

        if (firstBatch.count === 0) {
          const emptyArrowTable = buildArrowTableFromBatch(
            tableSpec,
            firstBatch,
          );
          const wasmTable = wasm.Table.fromIPCStream(
            tableToIPC(emptyArrowTable, "stream"),
          );
          // writeParquet takes ownership and frees both wasmTable and writerProps.
          const bytes = wasm.writeParquet(wasmTable, buildWriterProps());
          yield Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
          return;
        }

        let pendingBatch: NormalizedColumnBatch | null = firstBatch;

        const recordBatchStream = new ReadableStream(
          {
            async pull(controller) {
              try {
                if (aborted) {
                  controller.close();
                  return;
                }
                const batch =
                  pendingBatch ??
                  (await pullNormalizedBatch(
                    iterator,
                    tableSpec,
                    BATCH_ROW_LIMIT,
                    BATCH_BYTE_LIMIT,
                    () => aborted,
                  ));
                pendingBatch = null;

                if (aborted || batch.count === 0) {
                  controller.close();
                  return;
                }

                const arrowTable = buildArrowTableFromBatch(tableSpec, batch);
                const wasmTable = wasm.Table.fromIPCStream(
                  tableToIPC(arrowTable, "stream"),
                );
                const recordBatches = wasmTable.recordBatches();
                wasmTable.free();

                for (const rb of recordBatches) {
                  controller.enqueue(rb);
                }
              } catch (err) {
                controller.error(err);
              }
            },
            async cancel() {
              aborted = true;
              await closeIteratorOnce();
            },
          },
          { highWaterMark: 1 },
        );

        // transformParquetStream takes ownership and frees writerProps and consumed RecordBatches.
        const parquetWebStream = (await wasm.transformParquetStream(
          recordBatchStream,
          buildWriterProps(),
        )) as ReadableStream<Uint8Array>;

        activeReader = parquetWebStream.getReader();
        while (!aborted) {
          const { done, value } = await activeReader.read();
          if (done) break;
          // Wrap in a Node Buffer so BufferedStreamUploader treats each chunk as binary.
          yield Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        }
      } finally {
        if (activeReader) {
          await activeReader.cancel().catch(() => {});
          activeReader.releaseLock();
          activeReader = null;
        }
        await closeIteratorOnce();
      }
    })(),
    { objectMode: false },
  );

  // Hook _destroy so consumer stream.destroy() immediately unblocks a pending
  // Web reader.read() and returns the upstream Doris AsyncGenerator.
  const origDestroy = nodeStream._destroy.bind(nodeStream);
  nodeStream._destroy = (err, callback) => {
    aborted = true;
    void activeReader?.cancel().catch(() => {});
    void closeIteratorOnce().catch(() => {});
    origDestroy(err, callback);
  };

  return nodeStream;
}
