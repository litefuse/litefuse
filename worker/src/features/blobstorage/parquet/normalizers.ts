import { parseDorisUTCDateTimeFormat } from "@langfuse/shared/src/server";

export type ColumnValueKind =
  | "string"
  | "json_string"
  | "boolean"
  | "int32"
  | "int64"
  | "float64"
  | "timestamp_ms"
  | "string_list";

export function normalizeString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? value : String(value);
}

export function normalizeJsonString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") return value;
  return JSON.stringify(value, (_key, v) =>
    typeof v === "bigint" ? v.toString() : v,
  );
}

export function normalizeBoolean(value: unknown): boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const trimmed = value.trim().toLowerCase();
    if (trimmed === "true" || trimmed === "1") return true;
    if (trimmed === "false" || trimmed === "0" || trimmed === "") return false;
  }
  return Boolean(value);
}

export function normalizeInt32(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

export function normalizeInt64(value: unknown): bigint | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "bigint") return value;
  if (typeof value === "number") {
    return Number.isFinite(value) ? BigInt(Math.trunc(value)) : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^-?\d+$/.test(trimmed)) return BigInt(trimmed);
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? BigInt(Math.trunc(parsed)) : null;
  }
  return null;
}

export function normalizeFloat64(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

export function normalizeTimestampMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? Math.trunc(value) : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const ms = parseDorisUTCDateTimeFormat(trimmed).getTime();
    return Number.isNaN(ms) ? null : ms;
  }
  return null;
}

export function normalizeStringList(value: unknown): string[] | null {
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    return value.map((item) =>
      item === null || item === undefined ? "" : String(item),
    );
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return [];
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.map((item) =>
          item === null || item === undefined ? "" : String(item),
        );
      }
    } catch {
      // Fall back to single-element array if Doris text isn't JSON
    }
    return [value];
  }
  return [String(value)];
}

export const NORMALIZERS: Record<ColumnValueKind, (value: unknown) => unknown> =
  {
    string: normalizeString,
    json_string: normalizeJsonString,
    boolean: normalizeBoolean,
    int32: normalizeInt32,
    int64: normalizeInt64,
    float64: normalizeFloat64,
    timestamp_ms: normalizeTimestampMs,
    string_list: normalizeStringList,
  };

export function estimateNormalizedValueBytes(
  kind: ColumnValueKind,
  normalized: unknown,
): number {
  if (normalized === null || normalized === undefined) return 0;
  if (typeof normalized === "string") return normalized.length;
  if (kind === "string_list" && Array.isArray(normalized)) {
    let total = 0;
    for (const item of normalized) {
      total += typeof item === "string" ? item.length : 8;
    }
    return total;
  }
  return 16;
}
