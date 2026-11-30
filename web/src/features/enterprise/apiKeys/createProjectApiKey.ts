import { type NextApiRequest, type NextApiResponse } from "next";
import { prisma } from "@langfuse/shared/src/db";
import { logger, type ApiAccessScope } from "@langfuse/shared/src/server";
import { auditLog } from "@/src/features/audit-logs/auditLog";
import { createAndAddApiKeysToDb } from "@langfuse/shared/src/server/auth/apiKeys";
import { z } from "zod/v4";
import {
  API_KEY_PERMISSIONS_DISABLED_MESSAGE,
  ApiKeyPermissionSchema,
  isApiKeyPermissionCreatable,
} from "@/src/features/public-api/server/apiKeyPermissions";

const CreateProjectApiKeyBody = z.object({
  note: z.string().optional(),
  publicKey: z.string().optional(),
  secretKey: z.string().optional(),
  permission: ApiKeyPermissionSchema.default("FULL"),
});

/**
 * Create a project-level API key (POST /api/public/projects/{id}/apiKeys).
 * Supports optional predefined keys (publicKey + secretKey must be provided together and start with pk-lf-/sk-lf-).
 */
export async function createProjectApiKey(
  req: NextApiRequest,
  res: NextApiResponse,
  projectId: string,
  scope: ApiAccessScope,
) {
  const parsed = CreateProjectApiKeyBody.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({
      message: "Invalid request body",
      details: parsed.error.format(),
    });
  }

  const { note, publicKey, secretKey, permission } = parsed.data;

  if (!isApiKeyPermissionCreatable(permission)) {
    return res.status(400).json({
      message: API_KEY_PERMISSIONS_DISABLED_MESSAGE,
    });
  }

  if (publicKey || secretKey) {
    if (!publicKey || !secretKey) {
      return res.status(400).json({
        message:
          "Both publicKey and secretKey must be provided together when specifying predefined keys",
      });
    }

    if (!publicKey.startsWith("pk-lf-")) {
      return res.status(400).json({
        message: "publicKey must start with 'pk-lf-'",
      });
    }

    if (!secretKey.startsWith("sk-lf-")) {
      return res.status(400).json({
        message: "secretKey must start with 'sk-lf-'",
      });
    }
  }

  try {
    const apiKeyMeta = await createAndAddApiKeysToDb({
      prisma,
      entityId: projectId,
      note,
      scope: "PROJECT",
      permission,
      predefinedKeys:
        publicKey && secretKey ? { publicKey, secretKey } : undefined,
    });

    await auditLog({
      apiKeyId: scope.apiKeyId,
      orgId: scope.orgId,
      projectId,
      resourceType: "apiKey",
      resourceId: apiKeyMeta.id,
      action: "create",
      after: { permission: apiKeyMeta.permission },
    });

    logger.info(`Created API key ${apiKeyMeta.id} for project ${projectId}`);

    return res.status(201).json(apiKeyMeta);
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.includes("Unique constraint") ||
        error.message.includes("unique constraint"))
    ) {
      return res.status(409).json({
        message:
          "API key with the provided publicKey or secretKey already exists",
      });
    }

    logger.error("Failed to create project API key", error);
    return res.status(500).json({ message: "Internal server error" });
  }
}
