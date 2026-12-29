import { describe, expect, it } from "vitest";
import {
  authorize,
  canPerform,
  type Principal,
  SERVICE_PRINCIPAL_SCOPES,
  WORKSPACE_ACTIONS,
  WORKSPACE_ROLES,
} from "./index.js";

function user(role: "viewer" | "editor" | "admin" | "owner"): Principal {
  return {
    kind: "user",
    actorId: `user:${role}`,
    userId: `user:${role}`,
    sessionId: "session:test",
    workspaceId: "workspace:test",
    role,
  };
}

describe("workspace authorization matrix", () => {
  it("grants monotonically broader role capabilities", () => {
    const viewer = user("viewer");
    const viewerActions: readonly string[] = [
      "workspace:read",
      "members:read",
      "skills:read",
      "contexts:read",
      "analytics:read",
    ];
    for (const action of WORKSPACE_ACTIONS) {
      expect(canPerform(viewer, action), `viewer permission: ${action}`).toBe(
        viewerActions.includes(action),
      );
    }
    expect(canPerform(user("editor"), "skills:write")).toBe(true);
    expect(canPerform(user("admin"), "members:write")).toBe(true);
    for (const action of WORKSPACE_ACTIONS) {
      expect(canPerform(user("owner"), action)).toBe(true);
    }
  });

  it("prevents non-owner workspace deletion", () => {
    for (const role of ["viewer", "editor", "admin"] as const) {
      expect(canPerform(user(role), "workspace:delete")).toBe(false);
      expect(() => authorize(user(role), "workspace:delete")).toThrowError(
        "not allowed",
      );
    }
    expect(canPerform(user("owner"), "workspace:delete")).toBe(true);
  });

  it("maps service principals to explicit scopes only", () => {
    const principal: Principal = {
      kind: "service",
      actorId: "service:ci",
      servicePrincipalId: "service:ci",
      workspaceId: "workspace:test",
      role: "editor",
      scopes: ["skills:read", "contexts:write"],
    };
    expect(canPerform(principal, "skills:read")).toBe(true);
    expect(canPerform(principal, "contexts:write")).toBe(true);
    expect(canPerform(principal, "workspace:update")).toBe(false);
  });
});

describe("publishing policy scope", () => {
  it.each(["viewer", "editor", "admin"] as const)(
    "grants only skills:policy from that scope to a %s key",
    (role) => {
      const key = {
        kind: "service",
        actorId: "test-key",
        servicePrincipalId: "test-key",
        workspaceId: "test-workspace",
        role,
      } as const;
      const scoped = { ...key, scopes: ["skills:policy"] } as const;
      expect(WORKSPACE_ACTIONS.filter((action) => canPerform(scoped, action))).toEqual(
        [],
      );
      expect(canPerform(scoped, "skills:policy")).toBe(true);
      expect(() => authorize(scoped, "skills:policy")).not.toThrow();

      const unscoped = {
        ...key,
        scopes: SERVICE_PRINCIPAL_SCOPES.filter((scope) => scope !== "skills:policy"),
      };
      expect(canPerform(unscoped, "skills:policy")).toBe(false);
      expect(() => authorize(unscoped, "skills:policy")).toThrowError(
        expect.objectContaining({ code: "AUTH_SCOPE_REQUIRED", status: 403 }),
      );

      const allScopes = { ...key, scopes: SERVICE_PRINCIPAL_SCOPES };
      expect(canPerform(allScopes, "skills:publish")).toBe(false);
      expect(() => authorize(allScopes, "skills:publish")).toThrowError("not allowed");
    },
  );

  it.each(WORKSPACE_ROLES)(
    "refuses skills:policy for a person with role %s",
    (role) => {
      expect(canPerform(user(role), "skills:policy")).toBe(false);
      expect(() => authorize(user(role), "skills:policy")).toThrowError("not allowed");
    },
  );
});
