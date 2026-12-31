import type { NextApiHandler } from "next";
import { isUserMetricsQuery } from "@/src/utils/userMetricsTransport";
import { createNextApiHandler } from "@trpc/server/adapters/next";
import { createTRPCContext } from "@/src/server/api/trpc";
import { appRouter } from "@/src/server/api/root";
import { env } from "@/src/env.mjs";
import { logger, traceException } from "@langfuse/shared/src/server";

export const config = {
  maxDuration: 240,
  api: {
    bodyParser: {
      sizeLimit: "4.5mb",
    },
  },
};

const options = {
  router: appRouter,
  createContext: createTRPCContext,
  onError: ({ path, error }) => {
    // User errors that should not be reported to Sentry
    const userErrorCodes = [
      "NOT_FOUND",
      "UNAUTHORIZED",
      "FORBIDDEN",
      "BAD_REQUEST",
      "PRECONDITION_FAILED",
    ];

    if (userErrorCodes.includes(error.code)) {
      logger.info(
        `tRPC route failed on ${path ?? "<no-path>"}: ${error.message}`,
        error,
      );
    } else {
      logger.error(
        `tRPC route failed on ${path ?? "<no-path>"}: ${error.message}`,
        error,
      );
      // Only report system errors to Sentry, not user errors
      traceException(error);
    }
    return error;
  },
  responseMeta() {
    return {
      headers: {
        "x-build-id": env.NEXT_PUBLIC_BUILD_ID,
      },
    };
  },
} satisfies Parameters<typeof createNextApiHandler<typeof appRouter>>[0];

const handleRequest = createNextApiHandler(options);
const handleUserMetrics = createNextApiHandler({
  ...options,
  allowMethodOverride: true,
});

const handler: NextApiHandler = (req, res) =>
  isUserMetricsQuery(req.query.trpc)
    ? handleUserMetrics(req, res)
    : handleRequest(req, res);

export default handler;
