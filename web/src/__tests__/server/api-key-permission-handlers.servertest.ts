/** @jest-environment node */

import { createMocks, type RequestMethod } from "node-mocks-http";
import { type NextApiRequest, type NextApiResponse } from "next";
import { v4 } from "uuid";
import { prisma } from "@langfuse/shared/src/db";
import { createOrgProjectAndApiKey } from "@langfuse/shared/src/server";
import mediaHandler from "@/src/pages/api/public/media/index";
import mediaByIdHandler from "@/src/pages/api/public/media/[mediaId]";
import projectsHandler from "@/src/pages/api/public/projects/index";
import promptsV1Handler from "@/src/pages/api/public/prompts";
import promptsV2Handler from "@/src/pages/api/public/v2/prompts/index";
import promptByNameV2Handler from "@/src/pages/api/public/v2/prompts/[promptName]/index";
import ingestionHandler from "@/src/pages/api/public/ingestion";
import mcpHandler from "@/src/pages/api/public/mcp/index";

type Permission = "FULL" | "INGESTION" | "VIEWER";
type Handler = (req: NextApiRequest, res: NextApiResponse) => unknown;

const createKey = async (permission: Permission) => {
  const { auth, publicKey, projectId } = await createOrgProjectAndApiKey();
  await prisma.apiKey.update({
    where: { publicKey },
    data: { permission },
  });
  return { auth, projectId };
};

const call = async (
  handler: Handler,
  params: {
    method: RequestMethod;
    auth: string;
    query?: Record<string, string>;
    body?: unknown;
  },
) => {
  const { req, res } = createMocks<NextApiRequest, NextApiResponse>({
    method: params.method,
    headers: {
      authorization: params.auth,
      "content-type": "application/json",
    },
    query: params.query ?? {},
    body: params.body as Record<string, unknown> | undefined,
  });
  await handler(req, res);
  const raw = res._getData();
  return {
    status: res._getStatusCode(),
    body: typeof raw === "string" && raw.length > 0 ? JSON.parse(raw) : raw,
  };
};

const mediaUploadBody = () => ({
  traceId: v4(),
  contentType: "image/png",
  contentLength: 1024,
  sha256Hash: Buffer.alloc(32, Math.floor(Math.random() * 255)).toString(
    "base64",
  ),
  field: "input",
});

const scoreEvent = () => ({
  id: v4(),
  type: "score-create",
  timestamp: new Date().toISOString(),
  body: { id: v4(), traceId: v4(), name: "quality", value: 1 },
});

const sdkLogEvent = () => ({
  id: v4(),
  type: "sdk-log",
  timestamp: new Date().toISOString(),
  body: { log: "hello" },
});

describe("media routes", () => {
  it("lets an INGESTION key request an upload URL and confirm the upload", async () => {
    const { auth } = await createKey("INGESTION");

    const upload = await call(mediaHandler, {
      method: "POST",
      auth,
      body: mediaUploadBody(),
    });
    const patch = await call(mediaByIdHandler, {
      method: "PATCH",
      auth,
      query: { mediaId: upload.body.mediaId },
      body: { uploadedAt: new Date().toISOString(), uploadHttpStatus: 200 },
    });

    expect(upload.status).toBe(201);
    expect(patch.status).toBe(200);
  });

  it("lets a VIEWER key read media metadata", async () => {
    const { auth } = await createKey("VIEWER");

    const { status } = await call(mediaByIdHandler, {
      method: "GET",
      auth,
      query: { mediaId: v4() },
    });

    expect(status).toBe(404);
  });

  it("rejects a VIEWER key requesting an upload URL", async () => {
    const { auth } = await createKey("VIEWER");

    const { status } = await call(mediaHandler, {
      method: "POST",
      auth,
      body: mediaUploadBody(),
    });

    expect(status).toBe(403);
  });
});

describe("GET /api/public/projects", () => {
  it.each(["FULL", "INGESTION", "VIEWER"] as const)(
    "returns the project of a %s key",
    async (permission) => {
      const { auth, projectId } = await createKey(permission);

      const { status, body } = await call(projectsHandler, {
        method: "GET",
        auth,
      });

      expect(status).toBe(200);
      expect(body.data.map((p: { id: string }) => p.id)).toEqual([projectId]);
    },
  );
});

describe("prompt routes", () => {
  it.each<[Permission, number]>([
    ["FULL", 200],
    ["VIEWER", 200],
    ["INGESTION", 403],
  ])("GET /v2/prompts with a %s key responds %s", async (permission, code) => {
    const { auth } = await createKey(permission);

    const { status } = await call(promptsV2Handler, { method: "GET", auth });

    expect(status).toBe(code);
  });

  it.each<[Permission, number]>([
    ["FULL", 404],
    ["VIEWER", 404],
    ["INGESTION", 403],
  ])(
    "GET /v2/prompts/{name} with a %s key responds %s",
    async (permission, code) => {
      const { auth } = await createKey(permission);

      const { status } = await call(promptByNameV2Handler, {
        method: "GET",
        auth,
        query: { promptName: `missing-${v4()}` },
      });

      expect(status).toBe(code);
    },
  );

  it.each<[Permission, number]>([
    ["FULL", 404],
    ["VIEWER", 404],
    ["INGESTION", 403],
  ])(
    "GET /prompts (v1) with a %s key responds %s",
    async (permission, code) => {
      const { auth } = await createKey(permission);

      const { status } = await call(promptsV1Handler, {
        method: "GET",
        auth,
        query: { name: `missing-${v4()}` },
      });

      expect(status).toBe(code);
    },
  );

  it.each(["VIEWER", "INGESTION"] as const)(
    "rejects prompt creation with a %s key",
    async (permission) => {
      const { auth } = await createKey(permission);
      const prompt = {
        name: `prompt-${v4()}`,
        prompt: "Hello",
        type: "text",
        labels: [],
      };

      const v2 = await call(promptsV2Handler, {
        method: "POST",
        auth,
        body: prompt,
      });
      const v1 = await call(promptsV1Handler, {
        method: "POST",
        auth,
        body: { ...prompt, isActive: false },
      });
      const remove = await call(promptByNameV2Handler, {
        method: "DELETE",
        auth,
        query: { promptName: prompt.name },
      });

      expect([v2.status, v1.status, remove.status]).toEqual([403, 403, 403]);
    },
  );
});

describe("POST /api/public/ingestion", () => {
  it("rejects score events from a VIEWER key per event", async () => {
    const { auth } = await createKey("VIEWER");
    const event = scoreEvent();

    const { status, body } = await call(ingestionHandler, {
      method: "POST",
      auth,
      body: { batch: [event] },
    });

    expect(status).toBe(207);
    expect(body.successes).toEqual([]);
    expect(body.errors).toEqual([
      expect.objectContaining({ id: event.id, status: 403 }),
    ]);
  });

  it("accepts sdk-log events from a VIEWER key", async () => {
    const { auth } = await createKey("VIEWER");
    const event = sdkLogEvent();

    const { status, body } = await call(ingestionHandler, {
      method: "POST",
      auth,
      body: { batch: [event] },
    });

    expect(status).toBe(207);
    expect(body.errors).toEqual([]);
  });

  it("accepts score events from an INGESTION key", async () => {
    const { auth } = await createKey("INGESTION");
    const event = scoreEvent();

    const { status, body } = await call(ingestionHandler, {
      method: "POST",
      auth,
      body: { batch: [event] },
    });

    expect(status).toBe(207);
    expect(body.errors).toEqual([]);
    expect(body.successes).toEqual([
      expect.objectContaining({ id: event.id, status: 201 }),
    ]);
  }, 60_000);
});

describe("MCP", () => {
  it("accepts a FULL key", async () => {
    const { auth } = await createKey("FULL");

    const { status } = await call(mcpHandler as Handler, {
      method: "POST",
      auth,
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });

    expect([401, 403]).not.toContain(status);
  });

  it.each(["INGESTION", "VIEWER"] as const)(
    "still rejects a %s key in phase 1",
    async (permission) => {
      const { auth } = await createKey(permission);

      const { status } = await call(mcpHandler as Handler, {
        method: "POST",
        auth,
        body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
      });

      expect(status).toBe(403);
    },
  );
});
