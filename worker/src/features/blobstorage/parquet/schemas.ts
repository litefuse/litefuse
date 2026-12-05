import {
  Bool,
  Data,
  DataType,
  Field,
  Float64,
  Int32,
  Int64,
  List,
  RecordBatch,
  Schema,
  Struct,
  Table,
  TimestampMillisecond,
  Utf8,
  makeBuilder,
  makeData,
} from "apache-arrow";
import {
  type ColumnValueKind,
  NORMALIZERS,
  estimateNormalizedValueBytes,
} from "./normalizers";

export type BlobExportTable =
  | "traces"
  | "observations"
  | "scores"
  | "observations_v2";

export interface ParquetColumnSpec {
  name: string;
  kind: ColumnValueKind;
  nullable: boolean;
}

export interface BlobParquetTableSpec {
  table: BlobExportTable;
  columns: readonly ParquetColumnSpec[];
  arrowSchema: Schema;
}

export interface NormalizedColumnBatch {
  count: number;
  estimatedBytes: number;
  columns: unknown[][];
}

function createArrowDataType(kind: ColumnValueKind): DataType {
  switch (kind) {
    case "string":
    case "json_string":
      return new Utf8();
    case "boolean":
      return new Bool();
    case "int32":
      return new Int32();
    case "int64":
      return new Int64();
    case "float64":
      return new Float64();
    case "timestamp_ms":
      return new TimestampMillisecond();
    case "string_list":
      return new List(new Field("item", new Utf8(), true));
  }
}

function col(
  name: string,
  kind: ColumnValueKind,
  nullable = true,
): ParquetColumnSpec {
  return { name, kind, nullable };
}

function buildTableSpec(
  table: BlobExportTable,
  columns: readonly ParquetColumnSpec[],
): BlobParquetTableSpec {
  const fields = columns.map(
    (c) => new Field(c.name, createArrowDataType(c.kind), c.nullable),
  );
  return {
    table,
    columns,
    arrowSchema: new Schema(fields),
  };
}

export const BLOB_PARQUET_SCHEMAS: Record<
  BlobExportTable,
  BlobParquetTableSpec
> = {
  traces: buildTableSpec("traces", [
    col("id", "string", false),
    col("timestamp", "timestamp_ms", false),
    col("name", "string"),
    col("environment", "string"),
    col("project_id", "string", false),
    col("metadata", "json_string"),
    col("user_id", "string"),
    col("session_id", "string"),
    col("release", "string"),
    col("version", "string"),
    col("public", "boolean"),
    col("bookmarked", "boolean"),
    col("tags", "string_list"),
    col("input", "json_string"),
    col("output", "json_string"),
  ]),

  observations: buildTableSpec("observations", [
    col("id", "string", false),
    col("trace_id", "string"),
    col("project_id", "string", false),
    col("environment", "string"),
    col("type", "string"),
    col("parent_observation_id", "string"),
    col("start_time", "timestamp_ms", false),
    col("end_time", "timestamp_ms"),
    col("name", "string"),
    col("metadata", "json_string"),
    col("level", "string"),
    col("status_message", "string"),
    col("version", "string"),
    col("input", "json_string"),
    col("output", "json_string"),
    col("provided_model_name", "string"),
    col("model_parameters", "json_string"),
    col("usage_details", "json_string"),
    col("cost_details", "json_string"),
    col("completion_start_time", "timestamp_ms"),
    col("prompt_name", "string"),
    col("prompt_version", "int32"),
  ]),

  scores: buildTableSpec("scores", [
    col("id", "string", false),
    col("timestamp", "timestamp_ms"),
    col("project_id", "string", false),
    col("environment", "string"),
    col("trace_id", "string"),
    col("observation_id", "string"),
    col("name", "string"),
    col("value", "float64"),
    col("source", "string"),
    col("comment", "string"),
    col("data_type", "string"),
    col("string_value", "string"),
  ]),

  observations_v2: buildTableSpec("observations_v2", [
    col("id", "string", false),
    col("trace_id", "string"),
    col("name", "string"),
    col("type", "string"),
    col("level", "string"),
    col("version", "string"),
    col("environment", "string"),
    col("user_id", "string"),
    col("session_id", "string"),
    col("tags", "string_list"),
    col("release", "string"),
    col("trace_name", "string"),
    col("total_cost", "float64"),
    col("latency", "int64"),
    col("input", "json_string"),
    col("output", "json_string"),
    col("metadata", "json_string"),
    col("start_time", "timestamp_ms", false),
    col("end_time", "timestamp_ms"),
    col("model", "string"),
    col("prompt_name", "string"),
    col("prompt_version", "int32"),
    col("status_message", "string"),
    col("parent_observation_id", "string"),
    col("event_version", "string"),
  ]),
};

/**
 * Pulls up to maxRows or maxBytes (whichever is reached first) from a Doris
 * row iterator and stores values in column-oriented arrays matching tableSpec.
 */
export async function pullNormalizedBatch(
  iterator: AsyncIterator<Record<string, unknown>>,
  tableSpec: BlobParquetTableSpec,
  maxRows: number,
  maxBytes: number,
  shouldAbort?: () => boolean,
): Promise<NormalizedColumnBatch> {
  const numCols = tableSpec.columns.length;
  const columns: unknown[][] = Array.from({ length: numCols }, () => []);
  let count = 0;
  let estimatedBytes = 0;

  while (count < maxRows && estimatedBytes < maxBytes && !shouldAbort?.()) {
    const next = await iterator.next();
    if (next.done || shouldAbort?.()) break;

    const row = next.value;
    let rowBytes = 0;

    for (let i = 0; i < numCols; i++) {
      const colSpec = tableSpec.columns[i];
      const normalized = NORMALIZERS[colSpec.kind](row[colSpec.name]);
      if (!colSpec.nullable && normalized === null) {
        throw new Error(
          `Non-nullable column '${colSpec.name}' in table '${tableSpec.table}' received null/undefined`,
        );
      }
      columns[i].push(normalized);
      rowBytes += estimateNormalizedValueBytes(colSpec.kind, normalized);
    }

    count++;
    estimatedBytes += rowBytes;
  }

  return { count, estimatedBytes, columns };
}

function buildColumnData(field: Field, values: unknown[]): Data {
  const builder = makeBuilder({
    type: field.type,
    nullValues: [null, undefined],
  });
  for (let i = 0; i < values.length; i++) {
    builder.append(values[i]);
  }
  return builder.finish().toVector().data[0];
}

export function buildArrowTableFromBatch(
  tableSpec: BlobParquetTableSpec,
  batch: NormalizedColumnBatch,
): Table {
  if (batch.count === 0) {
    return new Table(tableSpec.arrowSchema);
  }

  const children = tableSpec.arrowSchema.fields.map((field, idx) =>
    buildColumnData(field, batch.columns[idx]),
  );

  const structData = makeData({
    type: new Struct(tableSpec.arrowSchema.fields),
    length: batch.count,
    children,
  });

  const recordBatch = new RecordBatch(tableSpec.arrowSchema, structData);
  return new Table(tableSpec.arrowSchema, [recordBatch]);
}
