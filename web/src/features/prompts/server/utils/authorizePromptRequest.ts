import { ApiAuthService } from "@/src/features/public-api/server/apiAuth";
import { type NextApiRequest } from "next";
import { UnauthorizedError, ForbiddenError } from "@langfuse/shared";
import { prisma } from "@langfuse/shared/src/db";
import {
  type AuthHeaderValidVerificationResult,
  type ProjectApiAccessLevel,
  authorizeApiKeyAction,
  isProjectApiAccessLevel,
  redis,
} from "@langfuse/shared/src/server";
import { type ProjectScope } from "@/src/features/rbac/constants/projectAccessRights";

export async function authorizePromptRequestOrThrow(
  req: NextApiRequest,
  action: ProjectScope,
) {
  const authCheck = await new ApiAuthService(
    prisma,
    redis,
  ).verifyAuthHeaderAndReturnScope(req.headers.authorization);
  if (!authCheck.validKey) throw new UnauthorizedError(authCheck.error);
  if (!isProjectApiAccessLevel(authCheck.scope.accessLevel))
    throw new ForbiddenError(
      `Access denied - need to use basic auth with secret key to ${req.method} prompts`,
    );
  if (!authCheck.scope.projectId) {
    throw new ForbiddenError(`No valid projectId found for auth token`);
  }
  const authorization = authorizeApiKeyAction({
    principal: authCheck.scope,
    action,
    resource: { projectId: authCheck.scope.projectId },
  });
  if (!authorization.allowed) throw new ForbiddenError(authorization.message);

  return authCheck as AuthHeaderValidVerificationResult & {
    scope: { projectId: string; accessLevel: ProjectApiAccessLevel };
  };
}
