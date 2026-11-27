import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("@workos/authkit-tanstack-react-start", () => ({ getAuth: async () => ({ user: null }) }));

import { Effect } from "effect";

import { Route as GrokStatusRoute } from "#/routes/api/grok/status";
import { Route as ThreadRoute } from "#/routes/api/project/$projectId/thread/$threadId";
import { EdgeCallFailed, loadThread, persistedThreadWorkspace, runRoute, searchParams, toApiError } from "./api-route-server";
import { Unauthorized } from "./workos-session";

describe("signed-out requests", () => {
  it("answer 401 when a route reaches Convex without a session", async () => {
    const response = await runRoute(
      new Request("http://autopr.test/api/project/project-1/thread/thread-1"),
      Effect.as(loadThread({ projectId: "project-1", threadId: "thread-1" }), Response.json({})),
    );
    expect(response.status).toBe(401);
  });

  it("answer 401 from the model provider routes", async () => {
    const handlers = GrokStatusRoute.options.server?.handlers;
    if (!handlers || typeof handlers === "function") throw new Error("Expected GET handlers.");
    expect(await handlers.GET?.({ request: new Request("http://autopr.test/api/grok/status") } as never))
      .toMatchObject({ status: 401 });
  });

  it("answer 401 when deleting or titling a thread", async () => {
    const handlers = ThreadRoute.options.server?.handlers;
    if (!handlers || typeof handlers === "function") throw new Error("Expected thread handlers.");
    const params = { projectId: "project-1", threadId: "thread-1" };
    const request = (body?: unknown) => new Request("http://autopr.test/api/project/project-1/thread/thread-1", {
      method: body ? "POST" : "DELETE",
      body: body ? JSON.stringify(body) : undefined,
    });
    expect(await handlers.DELETE?.({ request: request(), params } as never)).toMatchObject({ status: 401 });
    expect(await handlers.POST?.({
      request: request({ action: "generate_title", message: "Fix the login flow" }),
      params,
    } as never)).toMatchObject({ status: 401 });
  });
});

describe("route plumbing", () => {
  it("classifies a failure nested in edge calls by what it is", () => {
    const nested = new EdgeCallFailed({ cause: new EdgeCallFailed({ cause: new Unauthorized() }) });
    expect(toApiError(nested, { status: 500, code: "FALLBACK", message: "Fallback." })).toMatchObject({
      status: 401,
      code: "UNAUTHORIZED",
    });
  });

  it("reads a repeated query key as its first value", async () => {
    const response = await runRoute(
      new Request("http://autopr.test/api/stream?startIndex=2&startIndex=9"),
      Effect.map(searchParams("startIndex", "missing"), (query) => Response.json(query)),
    );
    expect(await response.json()).toEqual({ startIndex: "2" });
  });
});

describe("persistedThreadWorkspace", () => {
  it("requires live branch inspection for checkout-mode workspaces", () => {
    expect(persistedThreadWorkspace({ workspaceMode: "checkout" })).toBeNull();
  });

  it("reuses a ready worktree", () => {
    expect(persistedThreadWorkspace({
      workspaceMode: "worktree",
      worktreeStatus: "ready",
      baseBranch: "main",
      featureBranch: "autopr/fix-rate-limit",
      worktreePath: "/home/.autopr/worktrees/widget/fix-rate-limit",
      headSha: "abc123",
    })).toMatchObject({
      workspaceMode: "worktree",
      featureBranch: "autopr/fix-rate-limit",
      worktreePath: "/home/.autopr/worktrees/widget/fix-rate-limit",
    });
  });

  it("requires explicit provisioning for a pending worktree", () => {
    expect(persistedThreadWorkspace({
      workspaceMode: "worktree",
      worktreeStatus: "pending",
      baseBranch: "main",
      featureBranch: "autopr/new-thread",
      worktreePath: "/home/.autopr/worktrees/widget/new-thread",
    })).toBeNull();
  });
});
