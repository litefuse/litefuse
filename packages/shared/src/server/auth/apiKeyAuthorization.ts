import {
  projectRoleAccessRights,
  projectScopes,
  type ProjectScope,
} from "../../features/rbac/projectAccessRights";
import type { ApiKeyPermission } from "@prisma/client";
import { eventTypes } from "../ingestion/types";

/**
 * How an API request authenticated. Project keys map to "project" (FULL),
 * "ingestion" or "viewer" by their permission; "scores" is public-key-only
 * bearer auth.
 */
export type ApiAccessLevel =
  | "organization"
  | "project"
  | "ingestion"
  | "viewer"
  | "scores";

export type ProjectApiAccessLevel = Extract<
  ApiAccessLevel,
  "project" | "ingestion" | "viewer"
>;

const PROJECT_API_ACCESS_LEVELS: ReadonlySet<ApiAccessLevel> = new Set([
  "project",
  "ingestion",
  "viewer",
]);

/** True for access levels that come from a project API key. */
export function isProjectApiAccessLevel(
  accessLevel: ApiAccessLevel,
): accessLevel is ProjectApiAccessLevel {
  return PROJECT_API_ACCESS_LEVELS.has(accessLevel);
}

/** Access level of a project API key with the given permission. */
export const projectApiKeyAccessLevel: Record<
  ApiKeyPermission,
  ProjectApiAccessLevel
> = {
  FULL: "project",
  INGESTION: "ingestion",
  VIEWER: "viewer",
};

export type ApiAuthorizationResult =
  | { allowed: true }
  | { allowed: false; message: string };

// FULL keys never get administrative rights over the project itself.
const FULL_KEY_EXCLUDED_ACTIONS: ReadonlySet<ProjectScope> = new Set([
  "projectMembers:read",
  "projectMembers:CUD",
  "apiKeys:read",
  "apiKeys:CUD",
  "project:update",
  "project:delete",
]);

const INGESTION_KEY_ACTIONS: readonly ProjectScope[] = [
  "traces:create",
  "scores:save",
  "media:create",
  "project:read",
];

const accessLevelActions: Record<ApiAccessLevel, ReadonlySet<ProjectScope>> = {
  project: new Set(
    projectScopes.filter((action) => !FULL_KEY_EXCLUDED_ACTIONS.has(action)),
  ),
  ingestion: new Set(INGESTION_KEY_ACTIONS),
  // Read rights of the VIEWER role; a write added to that role never reaches keys.
  viewer: new Set(
    projectRoleAccessRights.VIEWER.filter((action) => action.endsWith(":read")),
  ),
  scores: new Set<ProjectScope>(["scores:save"]),
  organization: new Set<ProjectScope>(),
};

function denialMessage(
  accessLevel: ApiAccessLevel,
  action: ProjectScope,
): string {
  switch (accessLevel) {
    case "ingestion":
      return `This API key can only ingest data and is not allowed to perform "${action}".`;
    case "viewer":
      return `This API key is read-only and is not allowed to perform "${action}".`;
    default:
      return `This API key is not allowed to perform "${action}".`;
  }
}

/**
 * Decides whether an authenticated API key may perform `action` on
 * `resource`. Returns a result object so callers can surface the reason.
 */
export function authorizeApiKeyAction({
  principal,
  action,
  resource,
}: {
  principal: { accessLevel: ApiAccessLevel; projectId: string | null };
  action: ProjectScope;
  resource: { projectId: string };
}): ApiAuthorizationResult {
  // Callers pass the key's own project today; this guards future resources.
  if (principal.projectId !== resource.projectId) {
    return {
      allowed: false,
      message: "This API key does not have access to this project.",
    };
  }
  if (!accessLevelActions[principal.accessLevel].has(action)) {
    return {
      allowed: false,
      message: denialMessage(principal.accessLevel, action),
    };
  }
  return { allowed: true };
}

/** The action an ingestion event requires, or null if it needs none. */
function ingestionEventAction(eventType: string): ProjectScope | null {
  if (eventType === eventTypes.SDK_LOG) return null;
  if (eventType === eventTypes.SCORE_CREATE) return "scores:save";
  return "traces:create";
}

export function isIngestionEventAuthorized({
  eventType,
  accessLevel,
}: {
  eventType: string;
  accessLevel: ApiAccessLevel;
}): boolean {
  const action = ingestionEventAction(eventType);
  return action === null || accessLevelActions[accessLevel].has(action);
}
