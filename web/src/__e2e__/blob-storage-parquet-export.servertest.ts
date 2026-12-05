import { execFileSync } from "child_process";
import { randomBytes, randomUUID } from "crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import waitForExpect from "wait-for-expect";
import { prisma } from "@langfuse/shared/src/db";
import {
  BlobStorageIntegrationQueue,
  QueueJobs,
  StorageServiceFactory,
  createAndAddApiKeysToDb,
  createBasicAuthHeader,
  createOrgProjectAndApiKey,
  provisionSplitForNewProject,
  queryDoris,
  tableFor,
} from "@langfuse/shared/src/server";

const WEB_BASE_URL = process.env.TEST_BASE_URL || "http://localhost:3000";
const WORKER_BASE_URL = process.env.WORKER_BASE_URL || "http://localhost:3030";
const MINIO_ENDPOINT =
  process.env.LITEFUSE_S3_EVENT_UPLOAD_ENDPOINT || "http://127.0.0.1:39090";
const MINIO_BUCKET = process.env.LITEFUSE_S3_EVENT_UPLOAD_BUCKET || "litefuse";
const MINIO_ACCESS_KEY_ID =
  process.env.LITEFUSE_S3_EVENT_UPLOAD_ACCESS_KEY_ID || "minio";
const MINIO_SECRET_ACCESS_KEY =
  process.env.LITEFUSE_S3_EVENT_UPLOAD_SECRET_ACCESS_KEY || "miniosecret";

type ExportTableName = "traces" | "observations" | "scores" | "observations_v2";

interface ExpectedColumn {
  name: string;
  type: string;
  nullable: boolean;
}

const EXPECTED_SCHEMAS: Record<ExportTableName, ExpectedColumn[]> = {
  traces: [
    { name: "id", type: "string", nullable: false },
    { name: "timestamp", type: "timestamp[ms]", nullable: false },
    { name: "name", type: "string", nullable: true },
    { name: "environment", type: "string", nullable: true },
    { name: "project_id", type: "string", nullable: false },
    { name: "metadata", type: "string", nullable: true },
    { name: "user_id", type: "string", nullable: true },
    { name: "session_id", type: "string", nullable: true },
    { name: "release", type: "string", nullable: true },
    { name: "version", type: "string", nullable: true },
    { name: "public", type: "bool", nullable: true },
    { name: "bookmarked", type: "bool", nullable: true },
    { name: "tags", type: "list<item: string>", nullable: true },
    { name: "input", type: "string", nullable: true },
    { name: "output", type: "string", nullable: true },
  ],
  observations: [
    { name: "id", type: "string", nullable: false },
    { name: "trace_id", type: "string", nullable: true },
    { name: "project_id", type: "string", nullable: false },
    { name: "environment", type: "string", nullable: true },
    { name: "type", type: "string", nullable: true },
    { name: "parent_observation_id", type: "string", nullable: true },
    { name: "start_time", type: "timestamp[ms]", nullable: false },
    { name: "end_time", type: "timestamp[ms]", nullable: true },
    { name: "name", type: "string", nullable: true },
    { name: "metadata", type: "string", nullable: true },
    { name: "level", type: "string", nullable: true },
    { name: "status_message", type: "string", nullable: true },
    { name: "version", type: "string", nullable: true },
    { name: "input", type: "string", nullable: true },
    { name: "output", type: "string", nullable: true },
    { name: "provided_model_name", type: "string", nullable: true },
    { name: "model_parameters", type: "string", nullable: true },
    { name: "usage_details", type: "string", nullable: true },
    { name: "cost_details", type: "string", nullable: true },
    { name: "completion_start_time", type: "timestamp[ms]", nullable: true },
    { name: "prompt_name", type: "string", nullable: true },
    { name: "prompt_version", type: "int32", nullable: true },
  ],
  scores: [
    { name: "id", type: "string", nullable: false },
    { name: "timestamp", type: "timestamp[ms]", nullable: true },
    { name: "project_id", type: "string", nullable: false },
    { name: "environment", type: "string", nullable: true },
    { name: "trace_id", type: "string", nullable: true },
    { name: "observation_id", type: "string", nullable: true },
    { name: "name", type: "string", nullable: true },
    { name: "value", type: "double", nullable: true },
    { name: "source", type: "string", nullable: true },
    { name: "comment", type: "string", nullable: true },
    { name: "data_type", type: "string", nullable: true },
    { name: "string_value", type: "string", nullable: true },
  ],
  observations_v2: [
    { name: "id", type: "string", nullable: false },
    { name: "trace_id", type: "string", nullable: true },
    { name: "name", type: "string", nullable: true },
    { name: "type", type: "string", nullable: true },
    { name: "level", type: "string", nullable: true },
    { name: "version", type: "string", nullable: true },
    { name: "environment", type: "string", nullable: true },
    { name: "user_id", type: "string", nullable: true },
    { name: "session_id", type: "string", nullable: true },
    { name: "tags", type: "list<item: string>", nullable: true },
    { name: "release", type: "string", nullable: true },
    { name: "trace_name", type: "string", nullable: true },
    { name: "total_cost", type: "double", nullable: true },
    { name: "latency", type: "int64", nullable: true },
    { name: "input", type: "string", nullable: true },
    { name: "output", type: "string", nullable: true },
    { name: "metadata", type: "string", nullable: true },
    { name: "start_time", type: "timestamp[ms]", nullable: false },
    { name: "end_time", type: "timestamp[ms]", nullable: true },
    { name: "model", type: "string", nullable: true },
    { name: "prompt_name", type: "string", nullable: true },
    { name: "prompt_version", type: "int32", nullable: true },
    { name: "status_message", type: "string", nullable: true },
    { name: "parent_observation_id", type: "string", nullable: true },
    { name: "event_version", type: "string", nullable: true },
  ],
};

interface PyArrowInspectResult {
  formatVersion: string;
  createdBy: string;
  numRowGroups: number;
  numRows: number;
  compressions: string[][];
  schema: ExpectedColumn[];
  rows: Record<string, unknown>[];
}

interface ParquetWasmInspectResult {
  rowGroupCount: number;
  numRows: number;
  columns: string[];
}

function inspectWithParquetWasm(filePath: string): ParquetWasmInspectResult {
  const workerDir = path.resolve(process.cwd(), "../worker");
  const script = [
    'const fs = require("fs");',
    'const wasm = require("parquet-wasm/node");',
    'const arrow = require("apache-arrow");',
    "const bytes = new Uint8Array(fs.readFileSync(process.argv[1]));",
    "const meta = wasm.readMetadata(bytes);",
    "const ipc = wasm.readParquet(bytes).intoIPCStream();",
    "const table = arrow.tableFromIPC(ipc);",
    "console.log(JSON.stringify({",
    "  rowGroupCount: meta.numRowGroups(),",
    "  numRows: table.numRows,",
    "  columns: table.schema.fields.map((f) => f.name),",
    "}));",
  ].join("\n");

  const stdout = execFileSync(process.execPath, ["-e", script, filePath], {
    cwd: workerDir,
    encoding: "utf8",
  });
  return JSON.parse(stdout) as ParquetWasmInspectResult;
}

function inspectWithPyArrow(filePath: string): PyArrowInspectResult {
  const pyScript = [
    "import json, sys",
    "import pyarrow.parquet as pq",
    "pf = pq.ParquetFile(sys.argv[1])",
    "md = pf.metadata",
    "compressions = []",
    "for rg_idx in range(md.num_row_groups):",
    "    rg = md.row_group(rg_idx)",
    "    compressions.append([rg.column(c).compression for c in range(rg.num_columns)])",
    "schema = [{'name': f.name, 'type': str(f.type), 'nullable': f.nullable} for f in pf.schema_arrow]",
    "table = pf.read()",
    "rows = json.loads(json.dumps(table.to_pylist(), default=lambda o: o.isoformat() if hasattr(o, 'isoformat') else str(o)))",
    "print(json.dumps({",
    "    'formatVersion': md.format_version,",
    "    'createdBy': md.created_by,",
    "    'numRowGroups': md.num_row_groups,",
    "    'numRows': md.num_rows,",
    "    'compressions': compressions,",
    "    'schema': schema,",
    "    'rows': rows,",
    "}))",
  ].join("\n");

  const stdout = execFileSync("python3", ["-c", pyScript, filePath], {
    encoding: "utf8",
  });
  return JSON.parse(stdout) as PyArrowInspectResult;
}

function readDatasetDirectoryWithPyArrow(dirPath: string): {
  numRows: number;
  columnNames: string[];
} {
  const pyScript = [
    "import json, sys",
    "import pyarrow.dataset as ds",
    "dataset = ds.dataset(sys.argv[1], format='parquet')",
    "table = dataset.to_table()",
    "print(json.dumps({",
    "    'numRows': table.num_rows,",
    "    'columnNames': table.column_names,",
    "}))",
  ].join("\n");

  const stdout = execFileSync("python3", ["-c", pyScript, dirPath], {
    encoding: "utf8",
  });
  return JSON.parse(stdout) as { numRows: number; columnNames: string[] };
}

describe("Full-stack E2E: Blob Storage Parquet Export", () => {
  const storageService = StorageServiceFactory.getInstance({
    accessKeyId: MINIO_ACCESS_KEY_ID,
    secretAccessKey: MINIO_SECRET_ACCESS_KEY,
    bucketName: MINIO_BUCKET,
    endpoint: MINIO_ENDPOINT,
    region: "auto",
    forcePathStyle: true,
    useAzureBlob: false,
    awsSse: undefined,
    awsSseKmsKeyId: undefined,
  });

  let tempDir: string;
  const createdPrefixes: string[] = [];

  beforeAll(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), "lf-parquet-e2e-"));
  });

  afterAll(async () => {
    for (const prefix of createdPrefixes) {
      const files = await storageService.listFiles(prefix);
      if (files.length > 0) {
        await storageService.deleteFiles(files.map((f) => f.file));
      }
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("ingests telemetry, schedules Parquet export via API + worker, and validates all 5 Parquet layers", async () => {
    // 1. Verify live web and worker servers
    const [webHealth, workerHealth] = await Promise.all([
      fetch(`${WEB_BASE_URL}/api/public/health`),
      fetch(`${WORKER_BASE_URL}/api/health`),
    ]);
    expect(webHealth.status).toBe(200);
    expect(workerHealth.status).toBe(200);

    // 2. Provision Pro org, project, project API key, split Doris tables, and org API key
    const {
      projectId,
      orgId,
      auth: projectAuth,
    } = await createOrgProjectAndApiKey({
      plan: "Pro",
    });
    await provisionSplitForNewProject(projectId);

    const orgKey = await createAndAddApiKeysToDb({
      prisma,
      entityId: orgId,
      scope: "ORGANIZATION",
      note: "E2E Parquet Export Org Key",
    });
    const orgAuth = createBasicAuthHeader(orgKey.publicKey, orgKey.secretKey);

    const exportPrefix = `e2e-parquet-${projectId}/`;
    createdPrefixes.push(exportPrefix);

    // 3. Ingest backdated OTel spans (root + child generation) + backdated score (> 30 min lag window)
    const eventTimeMs = Date.now() - 45 * 60 * 1000;
    const eventIso = new Date(eventTimeMs).toISOString();
    const startNano = String(BigInt(eventTimeMs) * BigInt(1_000_000));
    const endNano = String(BigInt(eventTimeMs + 1234) * BigInt(1_000_000));

    const traceId = randomBytes(16).toString("hex");
    const rootSpanId = randomBytes(8).toString("hex");
    const childSpanId = randomBytes(8).toString("hex");
    const scoreId = randomUUID();

    const traceInput = JSON.stringify({
      query: "你好 🚀 Parquet E2E",
      count: 42,
    });
    const traceOutput = JSON.stringify({
      ok: true,
      message: "完成 🚀",
    });

    const otelRes = await fetch(`${WEB_BASE_URL}/api/public/otel/v1/traces`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: projectAuth,
        "x-langfuse-ingestion-version": "4",
      },
      body: JSON.stringify({
        resourceSpans: [
          {
            resource: { attributes: [] },
            scopeSpans: [
              {
                scope: { name: "langfuse-sdk", version: "5.0.0" },
                spans: [
                  {
                    traceId,
                    spanId: rootSpanId,
                    name: "订单流水 🚀 E2E",
                    kind: 1,
                    startTimeUnixNano: startNano,
                    endTimeUnixNano: endNano,
                    attributes: [
                      {
                        key: "langfuse.trace.name",
                        value: { stringValue: "订单流水 🚀 E2E" },
                      },
                      {
                        key: "langfuse.user.id",
                        value: { stringValue: "user-🚀" },
                      },
                      {
                        key: "langfuse.session.id",
                        value: { stringValue: "session-e2e-1" },
                      },
                      {
                        key: "langfuse.environment",
                        value: { stringValue: "production" },
                      },
                      {
                        key: "langfuse.release",
                        value: { stringValue: "v1.2.3" },
                      },
                      {
                        key: "langfuse.version",
                        value: { stringValue: "1.0.0" },
                      },
                      {
                        key: "langfuse.trace.public",
                        value: { boolValue: true },
                      },
                      {
                        key: "langfuse.trace.tags",
                        value: {
                          arrayValue: {
                            values: [
                              { stringValue: "prod" },
                              { stringValue: "parquet-e2e" },
                            ],
                          },
                        },
                      },
                      {
                        key: "langfuse.trace.input",
                        value: { stringValue: traceInput },
                      },
                      {
                        key: "langfuse.trace.output",
                        value: { stringValue: traceOutput },
                      },
                      {
                        key: "langfuse.observation.input",
                        value: { stringValue: traceInput },
                      },
                      {
                        key: "langfuse.observation.output",
                        value: { stringValue: traceOutput },
                      },
                      {
                        key: "langfuse.trace.metadata.env",
                        value: { stringValue: "staging" },
                      },
                    ],
                    status: {},
                  },
                  {
                    traceId,
                    spanId: childSpanId,
                    parentSpanId: rootSpanId,
                    name: "llm-generation-🚀",
                    kind: 1,
                    startTimeUnixNano: startNano,
                    endTimeUnixNano: endNano,
                    attributes: [
                      {
                        key: "langfuse.observation.type",
                        value: { stringValue: "generation" },
                      },
                      {
                        key: "langfuse.observation.level",
                        value: { stringValue: "DEFAULT" },
                      },
                      {
                        key: "langfuse.observation.model.name",
                        value: { stringValue: "gpt-4o-mini" },
                      },
                      {
                        key: "langfuse.observation.input",
                        value: { stringValue: '{"prompt":"你好 🚀"}' },
                      },
                      {
                        key: "langfuse.observation.output",
                        value: { stringValue: '{"completion":"回答 🚀"}' },
                      },
                      {
                        key: "langfuse.observation.usage_details",
                        value: {
                          stringValue: JSON.stringify({
                            input: 120,
                            output: 45,
                            total: 165,
                          }),
                        },
                      },
                      {
                        key: "langfuse.observation.cost_details",
                        value: {
                          stringValue: JSON.stringify({
                            input: 0.0012,
                            output: 0.0009,
                            total: 0.0021,
                          }),
                        },
                      },
                      {
                        key: "langfuse.observation.metadata.step",
                        value: { stringValue: "gen" },
                      },
                    ],
                    status: {},
                  },
                ],
              },
            ],
          },
        ],
      }),
    });
    expect(otelRes.status).toBe(200);

    const scoreRes = await fetch(`${WEB_BASE_URL}/api/public/ingestion`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: projectAuth,
      },
      body: JSON.stringify({
        batch: [
          {
            id: randomUUID(),
            type: "score-create",
            timestamp: eventIso,
            body: {
              id: scoreId,
              name: "accuracy",
              traceId,
              observationId: childSpanId,
              value: 0.95,
              dataType: "NUMERIC",
              comment: "精准度 🚀",
            },
          },
        ],
      }),
    });
    expect(scoreRes.status).toBe(207);

    // Wait until worker writes all ingested records into Doris
    await waitForExpect(async () => {
      const spanRows = await queryDoris<{ cnt: number }>({
        query: `SELECT count() as cnt FROM ${tableFor(projectId, "spans")} WHERE project_id = {projectId: String} AND trace_id = {traceId: String}`,
        params: { projectId, traceId },
      });
      expect(Number(spanRows[0]?.cnt ?? 0)).toBe(2);

      const scoreRows = await queryDoris<{ cnt: number }>({
        query: `SELECT count() as cnt FROM scores WHERE project_id = {projectId: String} AND id = {scoreId: String}`,
        params: { projectId, scoreId },
      });
      expect(Number(scoreRows[0]?.cnt ?? 0)).toBe(1);
    }, 60_000);

    // 4. Configure Blob Storage Integration with fileType=PARQUET via Public REST API
    const putRes = await fetch(
      `${WEB_BASE_URL}/api/public/integrations/blob-storage`,
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: orgAuth,
        },
        body: JSON.stringify({
          projectId,
          type: "S3_COMPATIBLE",
          bucketName: MINIO_BUCKET,
          endpoint: MINIO_ENDPOINT,
          region: "auto",
          accessKeyId: MINIO_ACCESS_KEY_ID,
          secretAccessKey: MINIO_SECRET_ACCESS_KEY,
          prefix: exportPrefix,
          exportFrequency: "hourly",
          enabled: true,
          forcePathStyle: true,
          fileType: "PARQUET",
          exportMode: "FULL_HISTORY",
          exportSource: "TRACES_OBSERVATIONS_EVENTS",
          compressed: true,
        }),
      },
    );
    expect(putRes.status).toBe(200);
    const putBody = (await putRes.json()) as {
      fileType: string;
      compressed: boolean;
    };
    expect(putBody.fileType).toBe("PARQUET");
    expect(putBody.compressed).toBe(true);

    // 5. Enqueue BlobStorageIntegrationJob so worker exports Shard 1 (non-empty)
    const schedulerQueue = BlobStorageIntegrationQueue.getInstance();
    expect(schedulerQueue).not.toBeNull();
    await schedulerQueue!.add(
      QueueJobs.BlobStorageIntegrationJob,
      {},
      { jobId: `e2e-sched-1-${randomUUID()}` },
    );

    await waitForExpect(async () => {
      const statusRes = await fetch(
        `${WEB_BASE_URL}/api/public/integrations/blob-storage/${projectId}`,
        {
          headers: { Authorization: orgAuth },
        },
      );
      expect(statusRes.status).toBe(200);
      const statusBody = (await statusRes.json()) as {
        syncStatus: string;
        lastSyncAt: string | null;
        lastError: string | null;
      };
      expect(statusBody.lastError).toBeNull();
      expect(statusBody.lastSyncAt).not.toBeNull();
      expect(statusBody.syncStatus).toBe("up_to_date");
    }, 60_000);

    // 6. Trigger an empty catch-up window (> 1s later for distinct filename) to produce a 0-row Parquet shard
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const emptyWindowStart = new Date(Date.now() - 35 * 60 * 1000);
    await prisma.blobStorageIntegration.update({
      where: { projectId },
      data: {
        lastSyncAt: emptyWindowStart,
        nextSyncAt: new Date(Date.now() - 1000),
      },
    });
    await schedulerQueue!.add(
      QueueJobs.BlobStorageIntegrationJob,
      {},
      { jobId: `e2e-sched-2-${randomUUID()}` },
    );

    const tables: ExportTableName[] = [
      "traces",
      "observations",
      "scores",
      "observations_v2",
    ];
    await waitForExpect(async () => {
      const integration = await prisma.blobStorageIntegration.findUnique({
        where: { projectId },
      });
      expect(integration?.lastError).toBeNull();
      expect(integration?.lastSyncAt?.getTime()).toBeGreaterThan(
        emptyWindowStart.getTime(),
      );
      for (const table of tables) {
        const listed = await storageService.listFiles(
          `${exportPrefix}${projectId}/${table}/`,
        );
        expect(listed).toHaveLength(2);
      }
    }, 60_000);

    // 7. 5-Layer Verification across all 4 tables (non-empty shard + 0-row shard)
    for (const table of tables) {
      const tablePrefix = `${exportPrefix}${projectId}/${table}/`;
      const listed = (await storageService.listFiles(tablePrefix)).sort(
        (a, b) => a.file.localeCompare(b.file),
      );
      expect(listed).toHaveLength(2);

      const tableDir = path.join(tempDir, table);
      mkdirSync(tableDir, { recursive: true });

      const shardPaths: string[] = [];
      const pyResults: PyArrowInspectResult[] = [];

      for (let i = 0; i < listed.length; i++) {
        const key = listed[i].file;
        expect(key).toMatch(
          new RegExp(
            `^e2e-parquet-${projectId}/${projectId}/${table}/\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}\\.parquet$`,
          ),
        );

        // Layer 1: S3 HTTP metadata & binary bytes
        const signedUrl = await storageService.getSignedUrl(key, 300, false);
        const objRes = await fetch(signedUrl);
        expect(objRes.status).toBe(200);
        expect(objRes.headers.get("content-type")).toBe(
          "application/vnd.apache.parquet",
        );

        const buf = Buffer.from(await objRes.arrayBuffer());
        expect(buf.byteLength).toBeGreaterThanOrEqual(8);

        // Layer 2: PAR1 container magic + parquet-wasm + pyarrow metadata
        expect(buf.subarray(0, 4).toString("ascii")).toBe("PAR1");
        expect(buf.subarray(buf.byteLength - 4).toString("ascii")).toBe("PAR1");

        const localPath = path.join(tableDir, `part-${i}.parquet`);
        writeFileSync(localPath, buf);
        shardPaths.push(localPath);

        const wasmRes = inspectWithParquetWasm(localPath);
        const pyRes = inspectWithPyArrow(localPath);
        pyResults.push(pyRes);

        expect(pyRes.formatVersion).toBe("1.0");
        expect(wasmRes.numRows).toBe(pyRes.numRows);
        expect(wasmRes.columns).toEqual(
          EXPECTED_SCHEMAS[table].map((c) => c.name),
        );

        // Layer 3: Exact Arrow Schema (column names, types, nullability)
        expect(pyRes.schema).toEqual(EXPECTED_SCHEMAS[table]);

        if (pyRes.numRows > 0) {
          expect(pyRes.numRowGroups).toBeGreaterThanOrEqual(1);
          expect(wasmRes.rowGroupCount).toBe(pyRes.numRowGroups);
          for (const rgCols of pyRes.compressions) {
            for (const codec of rgCols) {
              expect(codec).toBe("SNAPPY");
            }
          }
        }
      }

      // Shard 1 is non-empty, Shard 2 is 0-row valid Parquet
      const nonEmptyResult = pyResults[0];
      const emptyResult = pyResults[1];
      expect(nonEmptyResult.numRows).toBeGreaterThanOrEqual(1);
      expect(emptyResult.numRows).toBe(0);
      expect(shardPaths).toHaveLength(2);

      // Layer 4: Lossless business data round-trip checks
      if (table === "traces") {
        expect(nonEmptyResult.rows).toHaveLength(1);
        const row = nonEmptyResult.rows[0];
        expect(row.id).toBe(traceId);
        expect(row.project_id).toBe(projectId);
        expect(row.name).toBe("订单流水 🚀 E2E");
        expect(row.user_id).toBe("user-🚀");
        expect(row.session_id).toBe("session-e2e-1");
        expect(row.environment).toBe("production");
        expect(row.release).toBe("v1.2.3");
        expect(row.version).toBe("1.0.0");
        expect(row.public).toBe(true);
        expect(row.tags).toEqual(["prod", "parquet-e2e"]);
        expect(JSON.parse(row.input as string)).toEqual({
          query: "你好 🚀 Parquet E2E",
          count: 42,
        });
        expect(JSON.parse(row.output as string)).toEqual({
          ok: true,
          message: "完成 🚀",
        });
        expect(JSON.parse(row.metadata as string)).toMatchObject({
          env: "staging",
        });
      } else if (table === "observations") {
        expect(nonEmptyResult.rows).toHaveLength(2);
        const genRow = nonEmptyResult.rows.find((r) => r.id === childSpanId);
        expect(genRow).toBeDefined();
        expect(genRow!.trace_id).toBe(traceId);
        expect(genRow!.parent_observation_id).toBe(rootSpanId);
        expect(genRow!.name).toBe("llm-generation-🚀");
        expect(genRow!.type).toBe("GENERATION");
        expect(genRow!.provided_model_name).toBe("gpt-4o-mini");
        expect(JSON.parse(genRow!.input as string)).toEqual({
          prompt: "你好 🚀",
        });
        expect(JSON.parse(genRow!.output as string)).toEqual({
          completion: "回答 🚀",
        });
        expect(JSON.parse(genRow!.usage_details as string)).toMatchObject({
          input: 120,
          output: 45,
          total: 165,
        });
      } else if (table === "observations_v2") {
        expect(nonEmptyResult.rows).toHaveLength(2);
        const rootEvent = nonEmptyResult.rows.find((r) => r.id === rootSpanId);
        expect(rootEvent).toBeDefined();
        expect(rootEvent!.trace_name).toBe("订单流水 🚀 E2E");
        expect(rootEvent!.user_id).toBe("user-🚀");
        expect(rootEvent!.tags).toEqual(["prod", "parquet-e2e"]);

        const genEvent = nonEmptyResult.rows.find((r) => r.id === childSpanId);
        expect(genEvent).toBeDefined();
        expect(genEvent!.trace_id).toBe(traceId);
        expect(genEvent!.parent_observation_id).toBe(rootSpanId);
        expect(genEvent!.model).toBe("gpt-4o-mini");
        expect(genEvent!.latency).toBe(1234);
      } else if (table === "scores") {
        expect(nonEmptyResult.rows).toHaveLength(1);
        const scoreRow = nonEmptyResult.rows[0];
        expect(scoreRow.id).toBe(scoreId);
        expect(scoreRow.trace_id).toBe(traceId);
        expect(scoreRow.observation_id).toBe(childSpanId);
        expect(scoreRow.name).toBe("accuracy");
        expect(scoreRow.value).toBeCloseTo(0.95, 6);
        expect(scoreRow.comment).toBe("精准度 🚀");
      }

      // Layer 5: Multi-file wildcard read combining non-empty + 0-row shards in pyarrow.dataset
      const merged = readDatasetDirectoryWithPyArrow(tableDir);
      expect(merged.numRows).toBe(nonEmptyResult.numRows);
      expect(merged.columnNames).toEqual(
        EXPECTED_SCHEMAS[table].map((c) => c.name),
      );
    }
  }, 150_000);
});
