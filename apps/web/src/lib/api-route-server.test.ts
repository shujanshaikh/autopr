import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  action: vi.fn(async () => { throw new Error("Git status must not provision a workspace"); }),
}));

vi.mock("@workos/authkit-tanstack-react-start", () => ({ getAuth: async () => ({ user: null }) }));
vi.mock("convex/nextjs", async (importOriginal) => ({
  ...await importOriginal<typeof import("convex/nextjs")>(),
  fetchQuery: mocks.query,
  fetchAction: mocks.action,
}));

import { getFunctionName, type FunctionReference } from "convex/server";
import { Effect } from "effect";

import { Route as GrokStatusRoute } from "#/routes/api/grok/status";
import { Route as ThreadRoute } from "#/routes/api/project/$projectId/thread/$threadId";
import { EdgeCallFailed, loadThread, persistedThreadWorkspace, runRoute, searchParams, toApiError } from "./api-route-server";
import { WORKOS_ACCESS_TOKEN_HEADER } from "./workos-access-token";
import { Unauthorized } from "./workos-session";

beforeAll(() => vi.stubEnv("VITE_CONVEX_URL", "https://autopr-test.convex.cloud"));
afterAll(() => vi.unstubAllEnvs());

it("returns empty Git status without provisioning a pending thread", async () => {
  mocks.query.mockImplementation(async (ref: FunctionReference<"query">) =>
    getFunctionName(ref) === "projects:get"
      ? { projectId: "project-1", defaultBranch: "main", sandboxStatus: "ready", sandboxId: "base", sandboxRuntimeStatus: "started" }
      : { threadId: "thread-1", projectId: "project-1", workspaceMode: "worktree", worktreeStatus: "pending" });

  const handlers = ThreadRoute.options.server?.handlers;
  if (!handlers || typeof handlers === "function" || !handlers.GET) throw new Error("Expected thread GET handler.");
  const params = { projectId: "project-1", threadId: "thread-1" };
  const response = await handlers.GET({
    request: new Request("http://autopr.test/api/project/project-1/thread/thread-1?gitStatus=1", {
      headers: { [WORKOS_ACCESS_TOKEN_HEADER]: "test-token" },
    }),
    params,
  } as never);
  expect(response).toMatchObject({ status: 200 });
  if (!(response instanceof Response)) throw new Error("Expected a response.");
  expect(await response.json()).toMatchObject({ status: { isRepo: false, changedFiles: [], baseBranch: "main" } });
  expect(mocks.action).not.toHaveBeenCalled();
});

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

  it("reuses a ready checkout on the thread's own machine", () => {
    const ready = {
      workspaceMode: "worktree" as const,
      worktreeStatus: "ready" as const,
      baseBranch: "main",
      featureBranch: "autopr/fix-rate-limit",
      worktreePath: "/home/daytona/widget",
      headSha: "abc123",
    };
    expect(persistedThreadWorkspace({ ...ready, sandboxId: "thread-machine" })).toMatchObject({
      workspaceMode: "worktree",
      featureBranch: "autopr/fix-rate-limit",
      worktreePath: "/home/daytona/widget",
    });
    expect(persistedThreadWorkspace(ready)).toBeNull();
  });

  it("requires explicit provisioning for a pending worktree", () => {
    expect(persistedThreadWorkspace({
      workspaceMode: "worktree",
      worktreeStatus: "pending",
      baseBranch: "main",
      featureBranch: "autopr/new-thread",
      worktreePath: "/home/daytona/widget",
      sandboxId: "thread-machine",
    })).toBeNull();
  });
});
