import { z } from "zod/v4";
import { ApiKeyPermission } from "@langfuse/shared";
import { env } from "@/src/env.mjs";

export const ApiKeyPermissionSchema = z.enum(ApiKeyPermission);

export const API_KEY_PERMISSIONS_DISABLED_MESSAGE =
  "Only FULL API keys can be created on this instance. Set LITEFUSE_API_KEY_PERMISSIONS_ENABLED=true after every web instance supports API key permissions.";

/** FULL keys are always allowed; other levels need the rollout flag. */
export function isApiKeyPermissionCreatable(
  permission: ApiKeyPermission,
): boolean {
  return (
    permission === "FULL" || env.LITEFUSE_API_KEY_PERMISSIONS_ENABLED === "true"
  );
}
