import { expect, test } from "@playwright/test";
import { hash } from "bcryptjs";
import { execFileSync } from "child_process";
import { randomBytes, randomUUID } from "crypto";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import path from "path";
import { prisma } from "@langfuse/shared/src/db";
import {
  StorageServiceFactory,
  createAndAddApiKeysToDb,
  createBasicAuthHeader,
  provisionSplitForNewProject,
  queryDoris,
  tableFor,
} from "@langfuse/shared/src/server";
import { CloudConfigSchema } from "@langfuse/shared";

const WEB_BASE_URL =
  process.env.PLAYWRIGHT_BASE_URL ||
  process.env.TEST_BASE_URL ||
  "http://localhost:3000";
const MINIO_ENDPOINT =
  process.env.LITEFUSE_S3_EVENT_UPLOAD_ENDPOINT || "http://127.0.0.1:39090";
const MINIO_BUCKET = process.env.LITEFUSE_S3_EVENT_UPLOAD_BUCKET || "litefuse";
const MINIO_ACCESS_KEY_ID =
  process.env.LITEFUSE_S3_EVENT_UPLOAD_ACCESS_KEY_ID || "minio";
const MINIO_SECRET_ACCESS_KEY =
  process.env.LITEFUSE_S3_EVENT_UPLOAD_SECRET_ACCESS_KEY || "miniosecret";

test.describe("Blob Storage Parquet UI E2E", () => {
  const email = `parquet-ui-${randomUUID()}@example.com`;
  const password = "Password123!";
  let orgId: string;
  let projectId: string;
  let traceId: string;
  let scoreId: string;
  let exportPrefix: string;
  let tempDir: string;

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

  test.beforeAll(async () => {
    tempDir = mkdtempSync(path.join(tmpdir(), "lf-parquet-ui-e2e-"));

    const hashedPassword = await hash(password, 10);
    const user = await prisma.user.create({
      data: {
        email,
        name: "Parquet UI Tester",
        password: hashedPassword,
      },
    });

    const org = await prisma.organization.create({
      data: {
        id: randomUUID(),
        name: `parquet-ui-org-${randomUUID().slice(0, 8)}`,
        cloudConfig: CloudConfigSchema.parse({ plan: "Pro" }),
      },
    });
    orgId = org.id;

    await prisma.organizationMembership.create({
      data: {
        orgId: org.id,
        userId: user.id,
        role: "OWNER",
      },
    });

    projectId = randomUUID().replace(/-/g, "");
    exportPrefix = `ui-parquet-${projectId}/`;

    await prisma.project.create({
      data: {
        id: projectId,
        name: `parquet-ui-project-${projectId.slice(0, 8)}`,
        orgId: org.id,
      },
    });
    await provisionSplitForNewProject(projectId);

    const projectApiKey = await createAndAddApiKeysToDb({
      prisma,
      entityId: projectId,
      scope: "PROJECT",
      note: "Playwright Parquet E2E Key",
    });
    const projectAuth = createBasicAuthHeader(
      projectApiKey.publicKey,
      projectApiKey.secretKey,
    );

    // Backdate telemetry > 30 minutes so Run Now finds data in window
    const eventTimeMs = Date.now() - 45 * 60 * 1000;
    const startNano = String(BigInt(eventTimeMs) * BigInt(1_000_000));
    const endNano = String(BigInt(eventTimeMs + 500) * BigInt(1_000_000));

    traceId = randomBytes(16).toString("hex");
    const rootSpanId = randomBytes(8).toString("hex");
    scoreId = randomUUID();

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
                    name: "🚀 UI E2E Trace",
                    kind: 1,
                    startTimeUnixNano: startNano,
                    endTimeUnixNano: endNano,
                    attributes: [
                      {
                        key: "langfuse.trace.name",
                        value: { stringValue: "🚀 UI E2E Trace" },
                      },
                      {
                        key: "langfuse.trace.input",
                        value: { stringValue: '{"ui":"🚀"}' },
                      },
                      {
                        key: "langfuse.observation.input",
                        value: { stringValue: '{"ui":"🚀"}' },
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
            timestamp: new Date(eventTimeMs).toISOString(),
            body: {
              id: scoreId,
              name: "ui-score",
              traceId,
              value: 0.88,
              dataType: "NUMERIC",
            },
          },
        ],
      }),
    });
    expect(scoreRes.status).toBe(207);

    // Wait for OTel & Score ingestion to land in Doris
    await expect
      .poll(
        async () => {
          const spanRows = await queryDoris<{ cnt: number }>({
            query: `SELECT count() as cnt FROM ${tableFor(projectId, "spans")} WHERE project_id = {projectId: String} AND trace_id = {traceId: String}`,
            params: { projectId, traceId },
          });
          const scoreRows = await queryDoris<{ cnt: number }>({
            query: `SELECT count() as cnt FROM scores WHERE project_id = {projectId: String} AND id = {scoreId: String}`,
            params: { projectId, scoreId },
          });
          return (
            Number(spanRows[0]?.cnt ?? 0) >= 1 &&
            Number(scoreRows[0]?.cnt ?? 0) >= 1
          );
        },
        { timeout: 60_000 },
      )
      .toBe(true);
  });

  test.afterAll(async () => {
    const files = await storageService.listFiles(exportPrefix);
    if (files.length > 0) {
      await storageService.deleteFiles(files.map((f) => f.file));
    }
    rmSync(tempDir, { recursive: true, force: true });
    if (orgId) {
      await prisma.organization
        .delete({ where: { id: orgId } })
        .catch(() => {});
    }
  });

  test("configures PARQUET export in Settings UI, validates, runs export, and verifies MinIO parquet file", async ({
    page,
  }) => {
    page.on("dialog", (dialog) => dialog.accept());

    // 1. Sign in via UI
    await page.goto("/auth/sign-in");
    await page.fill('input[name="email"]', email);
    await page.fill('input[type="password"]', password);
    await expect(
      page.locator('button[data-testid="submit-email-password-sign-in-form"]'),
    ).toBeEnabled();
    await page.click(
      'button[data-testid="submit-email-password-sign-in-form"]',
    );
    await expect(page).toHaveURL(new RegExp(`/project/${projectId}`), {
      timeout: 30_000,
    });

    // 2. Navigate to Blob Storage integration settings page
    await page.goto(`/project/${projectId}/settings/integrations/blobstorage`);
    await expect(
      page.getByRole("heading", { name: "Configuration" }),
    ).toBeVisible();

    // 3. Select Storage Provider = S3 Compatible Storage
    await page
      .locator('button[role="combobox"]')
      .filter({ hasText: "AWS S3" })
      .click();
    await page.getByRole("option", { name: "S3 Compatible Storage" }).click();

    // 4. Fill MinIO endpoint credentials & prefix
    await page.fill('input[name="bucketName"]', MINIO_BUCKET);
    await page.fill('input[name="endpoint"]', MINIO_ENDPOINT);
    await page.fill('input[name="region"]', "auto");

    const forcePathStyleSwitch = page.getByRole("switch", {
      name: "Force Path Style",
    });
    if ((await forcePathStyleSwitch.getAttribute("aria-checked")) !== "true") {
      await forcePathStyleSwitch.click();
    }
    await expect(forcePathStyleSwitch).toHaveAttribute("aria-checked", "true");

    await page.fill('input[name="accessKeyId"]', MINIO_ACCESS_KEY_ID);
    await page.fill('input[name="secretAccessKey"]', MINIO_SECRET_ACCESS_KEY);
    await page.fill('input[name="prefix"]', exportPrefix);

    // 5. Open File Type selector, assert PARQUET option exists, and select PARQUET
    await page
      .locator('button[role="combobox"]')
      .filter({ hasText: "JSONL" })
      .click();
    const parquetOption = page.getByRole("option", { name: "PARQUET" });
    await expect(parquetOption).toBeVisible();
    await parquetOption.click();

    // 6. Enable integration and click Save
    const enabledSwitch = page.getByRole("switch", { name: "Enabled" });
    if ((await enabledSwitch.getAttribute("aria-checked")) !== "true") {
      await enabledSwitch.click();
    }
    await expect(enabledSwitch).toHaveAttribute("aria-checked", "true");

    const saveBtn = page.getByRole("button", { name: "Save" });
    const validateBtn = page.getByRole("button", { name: "Validate" });
    const runNowBtn = page.getByRole("button", { name: "Run Now" });

    await saveBtn.click();
    await expect(validateBtn).toBeEnabled({ timeout: 30_000 });
    await expect(runNowBtn).toBeEnabled({ timeout: 30_000 });

    // 7. Click Validate and assert success toast
    await validateBtn.click();
    await expect(page.getByText(/Test file:/)).toBeVisible({ timeout: 30_000 });

    // 8. Click Run Now and wait for .parquet files to land in MinIO
    await runNowBtn.click();

    await expect
      .poll(
        async () => {
          const integration = await prisma.blobStorageIntegration.findUnique({
            where: { projectId },
          });
          if (!integration?.lastSyncAt || integration.lastError) {
            return false;
          }
          const traces = await storageService.listFiles(
            `${exportPrefix}${projectId}/traces/`,
          );
          const observations = await storageService.listFiles(
            `${exportPrefix}${projectId}/observations/`,
          );
          const scores = await storageService.listFiles(
            `${exportPrefix}${projectId}/scores/`,
          );
          return (
            traces.some((f) => f.file.endsWith(".parquet")) &&
            observations.some((f) => f.file.endsWith(".parquet")) &&
            scores.some((f) => f.file.endsWith(".parquet"))
          );
        },
        { timeout: 60_000 },
      )
      .toBe(true);

    // 9. Fetch exported traces & scores .parquet from MinIO and verify with pyarrow
    const traceFiles = (
      await storageService.listFiles(`${exportPrefix}${projectId}/traces/`)
    ).filter((f) => f.file.endsWith(".parquet"));
    expect(traceFiles.length).toBeGreaterThanOrEqual(1);

    const traceUrl = await storageService.getSignedUrl(
      traceFiles[0].file,
      300,
      false,
    );
    const traceObjRes = await fetch(traceUrl);
    expect(traceObjRes.status).toBe(200);
    expect(traceObjRes.headers.get("content-type")).toBe(
      "application/vnd.apache.parquet",
    );
    const traceBuf = Buffer.from(await traceObjRes.arrayBuffer());
    expect(traceBuf.subarray(0, 4).toString("ascii")).toBe("PAR1");
    expect(traceBuf.subarray(traceBuf.byteLength - 4).toString("ascii")).toBe(
      "PAR1",
    );

    const localTraceParquet = path.join(tempDir, "traces.parquet");
    writeFileSync(localTraceParquet, traceBuf);
    const pyOut = execFileSync(
      "python3",
      [
        "-c",
        "import json, sys, pyarrow.parquet as pq; t = pq.read_table(sys.argv[1]); print(json.dumps(t.to_pylist(), default=str))",
        localTraceParquet,
      ],
      { encoding: "utf8" },
    );
    const decodedTraces = JSON.parse(pyOut) as Array<Record<string, unknown>>;
    expect(decodedTraces).toHaveLength(1);
    expect(decodedTraces[0].id).toBe(traceId);
    expect(decodedTraces[0].name).toBe("🚀 UI E2E Trace");
    expect(JSON.parse(decodedTraces[0].input as string)).toEqual({ ui: "🚀" });

    // 10. Reload page and verify PARQUET selection and sync timestamp persist in UI
    await page.reload();
    await expect(
      page.locator('button[role="combobox"]').filter({ hasText: "PARQUET" }),
    ).toBeVisible();
    await expect(page.getByText("Never (pending)")).toHaveCount(0);
  });
});
