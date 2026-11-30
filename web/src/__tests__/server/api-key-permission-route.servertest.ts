/** @jest-environment node */

import { createMocks } from "node-mocks-http";
import { type NextApiRequest, type NextApiResponse } from "next";
import { z } from "zod/v4";
import { prisma } from "@langfuse/shared/src/db";
import { createOrgProjectAndApiKey } from "@langfuse/shared/src/server";
import { createAuthedProjectAPIRoute } from "@/src/features/public-api/server/createAuthedProjectAPIRoute";
import { type ProjectScope } from "@/src/features/rbac/constants/projectAccessRights";

type Permission = "FULL" | "INGESTION" | "VIEWER";

const createKey = async (permission: Permission) => {
  const { auth, publicKey, projectId } = await createOrgProjectAndApiKey();
  await prisma.apiKey.update({
    where: { publicKey },
    data: { permission },
  });
  return { auth, projectId };
};

const callRoute = async (params: {
  action: ProjectScope;
  authorization: string;
}) => {
  const calls: string[] = [];
  const handler = createAuthedProjectAPIRoute({
    name: "Permission test route",
    action: params.action,
    responseSchema: z.any(),
    fn: async ({ auth }) => {
      calls.push(auth.scope.projectId);
      return { ok: true };
    },
  });
  const { req, res } = createMocks<NextApiRequest, NextApiResponse>({
    method: "GET",
    headers: { authorization: params.authorization },
  });
  await handler(req, res);
  return { status: res._getStatusCode(), body: res._getJSONData(), calls };
};

describe("createAuthedProjectAPIRoute permission checks", () => {
  it.each<[Permission, ProjectScope, number]>([
    ["FULL", "traces:read", 200],
    ["FULL", "traces:create", 200],
    ["INGESTION", "traces:create", 200],
    ["INGESTION", "traces:read", 403],
    ["INGESTION", "traces:delete", 403],
    ["VIEWER", "traces:read", 200],
    ["VIEWER", "traces:create", 403],
    ["VIEWER", "traces:delete", 403],
  ])(
    "%s key on a route requiring %s responds %s",
    async (permission, action, expectedStatus) => {
      const { auth } = await createKey(permission);

      const { status } = await callRoute({ action, authorization: auth });

      expect(status).toBe(expectedStatus);
    },
  );

  it("does not run the handler when the key lacks the action", async () => {
    const { auth } = await createKey("INGESTION");

    const { status, body, calls } = await callRoute({
      action: "traces:read",
      authorization: auth,
    });

    expect(status).toBe(403);
    expect(body.message).toContain("traces:read");
    expect(calls).toEqual([]);
  });

  it("passes the key's project to the handler when allowed", async () => {
    const { auth, projectId } = await createKey("VIEWER");

    const { calls } = await callRoute({
      action: "traces:read",
      authorization: auth,
    });

    expect(calls).toEqual([projectId]);
  });

  it("still rejects invalid credentials with 401", async () => {
    const { status } = await callRoute({
      action: "traces:read",
      authorization: `Basic ${Buffer.from("pk-missing:sk-missing").toString("base64")}`,
    });

    expect(status).toBe(401);
  });
});
