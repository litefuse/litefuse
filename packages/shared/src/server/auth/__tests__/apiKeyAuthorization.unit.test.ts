import { describe, expect, it, vi } from "vitest";
import {
  authorizeApiKeyAction,
  isIngestionEventAuthorized,
  type ApiAccessLevel,
} from "../apiKeyAuthorization";
import { projectRoleAccessRights } from "../../../features/rbac/projectAccessRights";
import type { ProjectScope } from "../../../features/rbac/projectAccessRights";

const principal = (accessLevel: ApiAccessLevel) => ({
  accessLevel,
  projectId: "project-a",
});

const isAllowed = (accessLevel: ApiAccessLevel, action: ProjectScope) =>
  authorizeApiKeyAction({
    principal: principal(accessLevel),
    action,
    resource: { projectId: "project-a" },
  }).allowed;

describe("authorizeApiKeyAction", () => {
  it.each<[ApiAccessLevel, ProjectScope, boolean]>([
    // FULL keys keep today's behavior on project data but get no admin rights.
    ["project", "traces:read", true],
    ["project", "traces:create", true],
    ["project", "traces:delete", true],
    ["project", "scores:save", true],
    ["project", "prompts:CUD", true],
    ["project", "datasets:CUD", true],
    ["project", "apiKeys:CUD", false],
    ["project", "apiKeys:read", false],
    ["project", "projectMembers:CUD", false],
    ["project", "project:update", false],
    ["project", "project:delete", false],

    // INGESTION keys only write telemetry and can resolve their own project.
    ["ingestion", "traces:create", true],
    ["ingestion", "scores:save", true],
    ["ingestion", "media:create", true],
    ["ingestion", "project:read", true],
    ["ingestion", "traces:read", false],
    ["ingestion", "scores:read", false],
    ["ingestion", "sessions:read", false],
    ["ingestion", "metrics:read", false],
    ["ingestion", "media:read", false],
    ["ingestion", "prompts:read", false],
    ["ingestion", "datasets:read", false],
    ["ingestion", "traces:delete", false],
    ["ingestion", "scores:CUD", false],
    ["ingestion", "prompts:CUD", false],

    // VIEWER keys read everything a VIEWER user can read and write nothing.
    ["viewer", "project:read", true],
    ["viewer", "traces:read", true],
    ["viewer", "scores:read", true],
    ["viewer", "sessions:read", true],
    ["viewer", "metrics:read", true],
    ["viewer", "media:read", true],
    ["viewer", "models:read", true],
    ["viewer", "prompts:read", true],
    ["viewer", "datasets:read", true],
    ["viewer", "comments:read", true],
    ["viewer", "llmApiKeys:read", true],
    ["viewer", "traces:create", false],
    ["viewer", "scores:save", false],
    ["viewer", "media:create", false],
    ["viewer", "traces:delete", false],
    ["viewer", "scores:CUD", false],
    ["viewer", "prompts:CUD", false],
    ["viewer", "datasets:CUD", false],
    ["viewer", "models:CUD", false],

    // Public-key-only bearer auth can only submit scores.
    ["scores", "scores:save", true],
    ["scores", "traces:create", false],
    ["scores", "project:read", false],
    ["scores", "traces:read", false],

    // Organization keys have no project-level rights.
    ["organization", "project:read", false],
    ["organization", "traces:read", false],
    ["organization", "traces:create", false],
  ])("%s key performing %s → allowed=%s", (accessLevel, action, expected) => {
    expect(isAllowed(accessLevel, action)).toBe(expected);
  });

  it("gives a VIEWER key every right of the VIEWER user role", () => {
    const denied = projectRoleAccessRights.VIEWER.filter(
      (action) => !isAllowed("viewer", action),
    );
    expect(denied).toEqual([]);
  });

  it("keeps VIEWER keys read-only even if the VIEWER role gains a write right", async () => {
    vi.resetModules();
    const rbac = await import("../../../features/rbac/projectAccessRights.js");
    rbac.projectRoleAccessRights.VIEWER.push("comments:CUD");
    try {
      const fresh = await import("../apiKeyAuthorization.js");
      const result = fresh.authorizeApiKeyAction({
        principal: principal("viewer"),
        action: "comments:CUD",
        resource: { projectId: "project-a" },
      });
      expect(result.allowed).toBe(false);
    } finally {
      rbac.projectRoleAccessRights.VIEWER.pop();
      vi.resetModules();
    }
  });

  it("denies a key acting on another project", () => {
    const result = authorizeApiKeyAction({
      principal: principal("project"),
      action: "traces:read",
      resource: { projectId: "project-b" },
    });
    expect(result.allowed).toBe(false);
  });

  it("names the missing action when an ingestion key tries to read", () => {
    const result = authorizeApiKeyAction({
      principal: principal("ingestion"),
      action: "traces:read",
      resource: { projectId: "project-a" },
    });
    expect(result).toMatchObject({ allowed: false });
    expect(!result.allowed && result.message).toContain("traces:read");
  });
});

describe("isIngestionEventAuthorized", () => {
  it.each<[string, ApiAccessLevel, boolean]>([
    ["sdk-log", "viewer", true],
    ["sdk-log", "ingestion", true],
    ["score-create", "project", true],
    ["score-create", "ingestion", true],
    ["score-create", "scores", true],
    ["score-create", "viewer", false],
    ["trace-create", "project", true],
    ["trace-create", "ingestion", true],
    ["trace-create", "scores", false],
    ["trace-create", "viewer", false],
    ["observation-create", "ingestion", true],
    ["observation-create", "viewer", false],
  ])("%s with %s key → allowed=%s", (eventType, accessLevel, expected) => {
    expect(isIngestionEventAuthorized({ eventType, accessLevel })).toBe(
      expected,
    );
  });
});
