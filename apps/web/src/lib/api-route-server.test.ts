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

import { Effect } from "effect";

import { Route as HarnessStatusRoute } from "#/routes/api/harness/status";
import { Route as ThreadRoute } from "#/routes/api/project/$projectId/thread/$threadId";
import { EdgeCallFailed, loadThread, runRoute, toApiError } from "./api-route-server";
import { Unauthorized } from "./workos-session";

beforeAll(() => vi.stubEnv("VITE_CONVEX_URL", "https://autopr-test.convex.cloud"));
afterAll(() => vi.unstubAllEnvs());

describe("signed-out requests", () => {
  it("answer 401 when a route reaches Convex without a session", async () => {
    const response = await runRoute(
      new Request("http://autopr.test/api/project/project-1/thread/thread-1"),
      Effect.as(loadThread({ projectId: "project-1", threadId: "thread-1" }), Response.json({})),
    );
    expect(response.status).toBe(401);
  });

  it("answer 401 from the model provider routes", async () => {
    const handlers = HarnessStatusRoute.options.server?.handlers;
    if (!handlers || typeof handlers === "function") throw new Error("Expected GET handlers.");
    expect(await handlers.GET?.({ request: new Request("http://autopr.test/api/harness/status") } as never))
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
});
