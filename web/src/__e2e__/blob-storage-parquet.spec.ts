import { expect, test } from "@playwright/test";
import { hash } from "bcryptjs";
import { randomUUID } from "crypto";
import { prisma } from "@langfuse/shared/src/db";
import { StorageServiceFactory } from "@langfuse/shared/src/server";
import { CloudConfigSchema } from "@langfuse/shared";

const MINIO_ENDPOINT =
  process.env.LITEFUSE_S3_EVENT_UPLOAD_ENDPOINT || "http://localhost:9090";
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
  let exportPrefix: string;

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
  });

  test.afterAll(async () => {
    if (exportPrefix) {
      const files = await storageService.listFiles(exportPrefix);
      if (files.length > 0) {
        await storageService.deleteFiles(files.map((f) => f.file));
      }
    }
    if (orgId) {
      await prisma.organization
        .delete({ where: { id: orgId } })
        .catch(() => {});
    }
  });

  test("configures PARQUET export in Settings UI, validates S3 upload, triggers Run Now, and persists selection", async ({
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

    // Confirm Postgres persistence of PARQUET integration
    const savedIntegration = await prisma.blobStorageIntegration.findUnique({
      where: { projectId },
    });
    expect(savedIntegration).not.toBeNull();
    expect(savedIntegration!.fileType).toBe("PARQUET");
    expect(savedIntegration!.enabled).toBe(true);
    expect(savedIntegration!.forcePathStyle).toBe(true);

    // 7. Click Validate and assert success toast + real validation file in MinIO
    await validateBtn.click();
    await expect(page.getByText(/Test file:/)).toBeVisible({ timeout: 30_000 });

    const uploadedValidationFiles =
      await storageService.listFiles(exportPrefix);
    expect(
      uploadedValidationFiles.some((f) =>
        f.file.includes("langfuse-validation-test-"),
      ),
    ).toBe(true);

    // 8. Click Run Now and verify the tRPC runNow mutation enqueues cleanly (200)
    const runNowResponsePromise = page.waitForResponse(
      (res) =>
        res.url().includes("blobStorageIntegration.runNow") &&
        res.status() === 200,
    );
    await runNowBtn.click();
    await runNowResponsePromise;

    // 9. Reload page and verify PARQUET selection persists in UI
    await page.reload();
    await expect(
      page.locator('button[role="combobox"]').filter({ hasText: "PARQUET" }),
    ).toBeVisible();
  });
});
