import { describe, expect, it } from "vitest";
import {
  BatchExportFileFormat,
  BlobStorageIntegrationFileType,
} from "../../index";

describe("BlobStorageIntegrationFileType & BatchExportFileFormat enums", () => {
  it("exposes PARQUET in BlobStorageIntegrationFileType", () => {
    expect(
      (BlobStorageIntegrationFileType as Record<string, string>).PARQUET,
    ).toBe("PARQUET");
  });

  it("keeps BatchExportFileFormat isolated without PARQUET", () => {
    expect(Object.values(BatchExportFileFormat).sort()).toEqual([
      "CSV",
      "JSON",
      "JSONL",
    ]);
  });
});
