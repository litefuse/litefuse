/** @jest-environment node */
import {
  createTRPCUntypedClient,
  type CreateTRPCClientOptions,
} from "@trpc/client";
import type { AppRouter } from "@/src/server/api/root";
import { api } from "./api";

jest.mock("@sentry/nextjs", () => ({ captureException: jest.fn() }));
jest.mock("../env.mjs", () => ({
  env: { NEXT_PUBLIC_BASE_PATH: "/litefuse" },
}));
jest.mock("../features/notifications/showVersionUpdateToast", () => ({}));
jest.mock("./trpcErrorToast", () => ({}));
jest.mock("@trpc/next", () => ({
  createTRPCNext: ({ config }: { config: () => unknown }) => config(),
}));

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

describe("Users menu transport", () => {
  const client = () =>
    createTRPCUntypedClient(
      api as unknown as CreateTRPCClientOptions<AppRouter>,
    );
  const input = {
    projectId: "project1",
    filter: [],
    userIds: Array.from(
      { length: 50 },
      (_, i) => "上海研发中心-智能计算实验室-联合测试用户-" + i,
    ),
  };
  it.each(["users.metrics", "users.metricsFromEvents"])(
    "keeps the entire %s page out of the request URI",
    async (path) => {
      const send = jest
        .fn()
        .mockResolvedValue(Response.json({ result: { data: { json: [] } } }));
      global.fetch = send;
      await expect(
        client().query(path, input, { context: { skipBatch: true } }),
      ).resolves.toEqual([]);
      expect(send).toHaveBeenCalledTimes(1);
      const [url, init] = send.mock.calls[0];
      expect(init.method).toBe("POST");
      expect(new URL(url).pathname).toBe("/litefuse/api/trpc/" + path);
      expect(new URL(url).search).toBe("");
      expect(JSON.parse(init.body).json).toEqual(input);
    },
  );
  it("keeps the user list on GET", async () => {
    const send = jest
      .fn()
      .mockResolvedValue(
        Response.json({ result: { data: { json: { users: [] } } } }),
      );
    global.fetch = send;
    await client().query("users.all", {
      projectId: "project1",
      limit: 50,
      page: 0,
      filter: [],
    });
    expect(send.mock.calls[0][1].method).toBe("GET");
  });
  it.each([200, 414, 502, 504])(
    "surfaces the HTTP status and procedure without showing the HTML body (%i)",
    async (status) => {
      global.fetch = jest.fn().mockResolvedValue(
        new Response("<html><h1>unexpected upstream body</h1></html>", {
          status,
          headers: { "content-type": "text/html; charset=UTF-8" },
        }),
      );
      const result = client().query("users.metrics", input);
      await expect(result).rejects.toMatchObject({
        message: expect.stringContaining("HTTP " + status),
      });
      await expect(result).rejects.toMatchObject({
        message: expect.stringContaining("users.metrics"),
      });
      await expect(result).rejects.not.toThrow(
        /unexpected upstream body|Unexpected token|<html>|project1/,
      );
    },
  );
  it("preserves structured tRPC errors", async () => {
    const error = {
      message: "Project unavailable",
      code: -32603,
      data: {
        httpStatus: 500,
        code: "INTERNAL_SERVER_ERROR",
        path: "users.metrics",
      },
    };
    global.fetch = jest
      .fn()
      .mockResolvedValue(
        Response.json({ error: { json: error } }, { status: 500 }),
      );
    await expect(client().query("users.metrics", input)).rejects.toMatchObject({
      message: error.message,
      data: error.data,
    });
  });
});
