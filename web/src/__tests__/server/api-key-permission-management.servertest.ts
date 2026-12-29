/** @jest-environment node */

import type { Session } from "next-auth";
import { createMocks } from "node-mocks-http";
import { type NextApiRequest, type NextApiResponse } from "next";
import { v4 } from "uuid";
import { prisma } from "@langfuse/shared/src/db";
import { type ApiAccessScope } from "@langfuse/shared/src/server";
import { appRouter } from "@/src/server/api/root";
import { createInnerTRPCContext } from "@/src/server/api/trpc";
import { env } from "@/src/env.mjs";
import { createProjectApiKey } from "@/src/features/enterprise/apiKeys/createProjectApiKey";
import { listProjectApiKeys } from "@/src/features/enterprise/apiKeys/listProjectApiKeys";

const setPermissionsFlag = (value: "true" | "false" | undefined) => {
  (
    env as unknown as { LITEFUSE_API_KEY_PERMISSIONS_ENABLED?: string }
  ).LITEFUSE_API_KEY_PERMISSIONS_ENABLED = value;
};

const prepare = async () => {
  const org = await prisma.organization.create({
    data: { id: v4(), name: `org-${v4()}` },
  });
  const project = await prisma.project.create({
    data: { id: v4(), name: `project-${v4()}`, orgId: org.id },
  });
  const user = await prisma.user.create({
    data: { id: v4(), email: `owner-${v4()}@test.com`, name: "Owner" },
  });
  await prisma.organizationMembership.create({
    data: { userId: user.id, orgId: org.id, role: "OWNER" },
  });
  const session: Session = {
    expires: "1",
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      canCreateOrganizations: true,
      organizations: [
        {
          id: org.id,
          name: org.name,
          role: "OWNER",
          plan: "cloud:developer",
          cloudConfig: undefined,
          metadata: {},
          aiFeaturesEnabled: false,
          projects: [
            {
              id: project.id,
              role: "OWNER",
              retentionDays: 30,
              deletedAt: null,
              name: project.name,
              metadata: {},
              hasTraces: false,
            },
          ],
        },
      ],
      featureFlags: {
        excludeClickhouseRead: false,
        templateFlag: true,
        experimentsV4Enabled: false,
        observationEvals: false,
        v4BetaToggleVisible: false,
      },
      admin: false,
    },
    environment: {
      enableExperimentalFeatures: false,
      selfHostedInstancePlan: "cloud:developer",
    },
  };
  const ctx = createInnerTRPCContext({ session, headers: {} });
  const caller = appRouter.createCaller({ ...ctx, prisma });
  return { org, project, caller };
};

const adminScope = (orgId: string): ApiAccessScope => ({
  projectId: null,
  accessLevel: "organization",
  orgId,
  plan: "self-hosted:enterprise",
  rateLimitOverrides: [],
  apiKeyId: "org-key-id",
  publicKey: "pk-lf-org",
  isIngestionSuspended: false,
});

const callAdminApi = async (
  handler: (
    req: NextApiRequest,
    res: NextApiResponse,
    projectId: string,
    scope: ApiAccessScope,
  ) => Promise<unknown>,
  params: { projectId: string; orgId: string; body?: unknown },
) => {
  const { req, res } = createMocks<NextApiRequest, NextApiResponse>({
    method: params.body === undefined ? "GET" : "POST",
    body: params.body as Record<string, unknown> | undefined,
  });
  await handler(req, res, params.projectId, adminScope(params.orgId));
  return { status: res._getStatusCode(), body: res._getJSONData() };
};

describe("API key permission management", () => {
  const originalFlag = (
    env as unknown as { LITEFUSE_API_KEY_PERMISSIONS_ENABLED?: string }
  ).LITEFUSE_API_KEY_PERMISSIONS_ENABLED;

  beforeEach(() => setPermissionsFlag("true"));
  afterAll(() =>
    setPermissionsFlag(originalFlag as "true" | "false" | undefined),
  );

  it("is enabled by default", () => {
    expect(originalFlag).toBe("true");
  });

  describe("projectApiKeys tRPC router", () => {
    it("creates a FULL key when no permission is given", async () => {
      const { project, caller } = await prepare();

      const created = await caller.projectApiKeys.create({
        projectId: project.id,
      });

      const stored = await prisma.apiKey.findUniqueOrThrow({
        where: { id: created.id },
      });
      expect(stored.permission).toBe("FULL");
    });

    it("creates a key with the requested permission and lists it", async () => {
      const { project, caller } = await prepare();

      const created = await caller.projectApiKeys.create({
        projectId: project.id,
        permission: "INGESTION",
      });
      const listed = await caller.projectApiKeys.byProjectId({
        projectId: project.id,
      });

      expect(created.permission).toBe("INGESTION");
      expect(listed).toEqual([
        expect.objectContaining({ id: created.id, permission: "INGESTION" }),
      ]);
    });

    it("records the permission in the audit log", async () => {
      const { project, caller } = await prepare();

      const created = await caller.projectApiKeys.create({
        projectId: project.id,
        permission: "VIEWER",
      });

      const entry = await prisma.auditLog.findFirstOrThrow({
        where: { resourceId: created.id, action: "create" },
      });
      expect(JSON.parse(entry.after ?? "{}")).toMatchObject({
        permission: "VIEWER",
      });
    });

    it("rejects new permission levels while the feature flag is off", async () => {
      setPermissionsFlag("false");
      const { project, caller } = await prepare();

      await expect(
        caller.projectApiKeys.create({
          projectId: project.id,
          permission: "INGESTION",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(
        await prisma.apiKey.count({ where: { projectId: project.id } }),
      ).toBe(0);
    });

    it("still creates FULL keys while the feature flag is off", async () => {
      setPermissionsFlag("false");
      const { project, caller } = await prepare();

      const created = await caller.projectApiKeys.create({
        projectId: project.id,
        permission: "FULL",
      });

      expect(created.permission).toBe("FULL");
    });

    it("rejects an unknown permission", async () => {
      const { project, caller } = await prepare();

      await expect(
        caller.projectApiKeys.create({
          projectId: project.id,
          permission: "ADMIN" as unknown as "FULL",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    });
  });

  describe("Admin API project keys", () => {
    it("creates a key with the requested permission", async () => {
      const { org, project } = await prepare();

      const { status, body } = await callAdminApi(createProjectApiKey, {
        projectId: project.id,
        orgId: org.id,
        body: { note: "instance-1", permission: "INGESTION" },
      });

      expect(status).toBe(201);
      expect(body.permission).toBe("INGESTION");
      const stored = await prisma.apiKey.findUniqueOrThrow({
        where: { id: body.id },
      });
      expect(stored.permission).toBe("INGESTION");
    });

    it("defaults to FULL", async () => {
      const { org, project } = await prepare();

      const { body } = await callAdminApi(createProjectApiKey, {
        projectId: project.id,
        orgId: org.id,
        body: { note: "default" },
      });

      expect(body.permission).toBe("FULL");
    });

    it("rejects an unknown permission with 400", async () => {
      const { org, project } = await prepare();

      const { status } = await callAdminApi(createProjectApiKey, {
        projectId: project.id,
        orgId: org.id,
        body: { permission: "ADMIN" },
      });

      expect(status).toBe(400);
    });

    it("rejects new permission levels while the feature flag is off", async () => {
      setPermissionsFlag("false");
      const { org, project } = await prepare();

      const { status } = await callAdminApi(createProjectApiKey, {
        projectId: project.id,
        orgId: org.id,
        body: { permission: "VIEWER" },
      });

      expect(status).toBe(400);
      expect(
        await prisma.apiKey.count({ where: { projectId: project.id } }),
      ).toBe(0);
    });

    it("lists keys with their permission", async () => {
      const { org, project } = await prepare();
      const { body: created } = await callAdminApi(createProjectApiKey, {
        projectId: project.id,
        orgId: org.id,
        body: { permission: "VIEWER" },
      });

      const { body } = await callAdminApi(
        async (req, res, projectId) => listProjectApiKeys(req, res, projectId),
        { projectId: project.id, orgId: org.id },
      );

      expect(body.apiKeys).toEqual([
        expect.objectContaining({ id: created.id, permission: "VIEWER" }),
      ]);
    });
  });
});
