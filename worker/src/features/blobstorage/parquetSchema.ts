import type { ParquetWriter } from "hyparquet-writer";

type SchemaElement = ConstructorParameters<
  typeof ParquetWriter
>[0]["schema"][number];

const text = { type: "BYTE_ARRAY", converted_type: "UTF8" } as const;
// Full string min/max values are repeated in uncompressed Parquet metadata.
const largeText = { ...text, statistics: false } as const;
const requiredText = { ...text, repetition_type: "REQUIRED" } as const;
const timestamp = {
  type: "INT64",
  converted_type: "TIMESTAMP_MILLIS",
} as const;
const requiredTimestamp = {
  ...timestamp,
  repetition_type: "REQUIRED",
} as const;
const promptVersion = { type: "INT32" } as const;
const boolean = { type: "BOOLEAN" } as const;
const tags = {
  converted_type: "LIST",
  num_children: 1,
  children: [
    { name: "list", repetition_type: "REPEATED", num_children: 1 },
    { name: "element", repetition_type: "OPTIONAL", ...text },
  ],
} as const;
const cost = {
  type: "FIXED_LEN_BYTE_ARRAY",
  converted_type: "DECIMAL",
  type_length: 16,
  precision: 38,
  scale: 12,
  statistics: false,
} as const;

type ExportField = Omit<SchemaElement, "name"> & {
  children?: readonly SchemaElement[];
  statistics?: boolean;
};

const fields = {
  traces: {
    id: text,
    timestamp: requiredTimestamp,
    name: text,
    environment: text,
    project_id: requiredText,
    metadata: largeText,
    user_id: text,
    session_id: text,
    release: text,
    version: text,
    public: boolean,
    bookmarked: boolean,
    tags,
    input: largeText,
    output: largeText,
  },
  observations: {
    id: requiredText,
    trace_id: text,
    project_id: requiredText,
    environment: text,
    type: text,
    parent_observation_id: text,
    start_time: requiredTimestamp,
    end_time: timestamp,
    name: text,
    metadata: largeText,
    level: text,
    status_message: largeText,
    version: text,
    input: largeText,
    output: largeText,
    provided_model_name: text,
    model_parameters: largeText,
    usage_details: largeText,
    cost_details: largeText,
    completion_start_time: timestamp,
    prompt_name: text,
    prompt_version: promptVersion,
  },
  observations_v2: {
    id: requiredText,
    trace_id: text,
    name: text,
    type: text,
    level: text,
    version: text,
    environment: text,
    user_id: text,
    session_id: text,
    tags,
    release: text,
    trace_name: text,
    total_cost: cost,
    latency: { type: "INT64" },
    input: largeText,
    output: largeText,
    metadata: largeText,
    start_time: requiredTimestamp,
    end_time: timestamp,
    model: text,
    prompt_name: text,
    prompt_version: promptVersion,
    status_message: largeText,
    parent_observation_id: text,
    event_version: text,
  },
  scores: {
    id: text,
    timestamp: requiredTimestamp,
    project_id: requiredText,
    environment: text,
    trace_id: text,
    observation_id: text,
    name: text,
    value: { type: "FLOAT" },
    source: text,
    comment: largeText,
    data_type: text,
    string_value: largeText,
  },
} as const satisfies Record<string, Record<string, ExportField>>;

export type BlobExportTable = keyof typeof fields;
export type BlobExportRow = Record<string, unknown>;

export function parquetSchema(table: BlobExportTable): SchemaElement[] {
  const columns = Object.entries<ExportField>(fields[table]);
  return [
    { name: "root", num_children: columns.length },
    ...columns.flatMap(([name, { children = [], statistics, ...field }]) => [
      { name, repetition_type: "OPTIONAL" as const, ...field },
      ...children,
    ]),
  ];
}

export function parquetColumns(table: BlobExportTable, rows: BlobExportRow[]) {
  return Object.entries<ExportField>(fields[table]).map(([name, field]) => ({
    name,
    statistics: field.statistics,
    offsetIndex: false,
    data: rows.map((row) => {
      const value = row[name];
      if (value == null) {
        if (field.repetition_type === "REQUIRED")
          throw new Error(`Missing Parquet column ${name}`);
        return null;
      }

      const converted = convertField(
        name,
        field.converted_type ?? field.type,
        value,
      );
      if (converted === undefined)
        throw new Error(`Invalid value for Parquet column ${name}`);
      return converted;
    }),
  }));
}

function convertField(
  column: string,
  type: string | undefined,
  value: unknown,
) {
  switch (type) {
    case "UTF8":
      if (typeof value !== "string") return;
      if (column !== "metadata") return value;
      // The query wraps the JSON in an array so its original bytes survive the cast.
      if (value.startsWith("[") && value.endsWith("]"))
        return value.slice(1, -1);
      return;
    case "LIST": {
      if (typeof value !== "string") return;
      const elements: unknown = JSON.parse(value);
      if (
        Array.isArray(elements) &&
        elements.every(
          (element) => element === null || typeof element === "string",
        )
      ) {
        return elements;
      }
      return;
    }
    case "TIMESTAMP_MILLIS": {
      const time =
        value instanceof Date
          ? value
          : typeof value === "string"
            ? new Date(value.replace(" ", "T") + "Z")
            : undefined;
      if (time && Number.isFinite(time.getTime())) return time;
      return;
    }
    case "BOOLEAN":
      if (value === true || value === 1 || value === "1") return true;
      if (value === false || value === 0 || value === "0") return false;
      return;
    case "INT32":
      if (typeof value === "number" && Number.isInteger(value)) return value;
      return;
    case "INT64":
      if (typeof value === "number" && Number.isSafeInteger(value))
        return BigInt(value);
      if (typeof value === "string" && /^-?\d+$/.test(value))
        return BigInt(value);
      return;
    case "FLOAT":
      if (typeof value === "number") return value;
      return;
    case "DECIMAL": {
      if (typeof value !== "string") return;
      const match = /^(-?)(\d{1,26})(?:\.(\d{1,12}))?$/.exec(value);
      if (!match) return;
      const [, sign, integral, fraction = ""] = match;
      // The writer takes an already-scaled bigint and keeps every digit.
      return BigInt(sign + integral + fraction.padEnd(12, "0"));
    }
  }
}
