type ParquetWasmNode = typeof import("parquet-wasm/node");

let wasmModulePromise: Promise<ParquetWasmNode> | null = null;

/**
 * Lazily loads parquet-wasm/node once per worker process so non-export worker
 * startups do not pay the WebAssembly initialization cost upfront.
 */
export function getInitializedParquetWasm(): Promise<ParquetWasmNode> {
  if (!wasmModulePromise) {
    wasmModulePromise = import("parquet-wasm/node");
  }
  return wasmModulePromise;
}
