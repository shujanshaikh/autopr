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

import { Route as MobileAuthRoute } from "#/routes/api/mobile/auth";
import { Route as HarnessStatusRoute } from "#/routes/api/harness/status";
import { Route as ThreadRoute } from "#/routes/api/project/$projectId/thread/$threadId";
import { cachedJsonResponse, loadThread, PRIVATE_REVALIDATE_CACHE_CONTROL, runRoute } from "./api-route-server";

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

describe("API request boundaries", () => {
  const url = "https://autopr.test/api/harness/keys";

  it("checks the origin before running a cookie-authenticated write", async () => {
    const write = vi.fn(() => Response.json({}));
    const send = (headers: Record<string, string>) => runRoute(
      new Request(url, { method: "PUT", headers: { ...headers, cookie: "session=test" } }),
      Effect.sync(write),
    );
    expect((await send({ origin: "https://other.autopr.test" })).status).toBe(403);
    expect((await send({})).status).toBe(403);
    expect(write).not.toHaveBeenCalled();
    expect((await send({ origin: "https://autopr.test" })).status).toBe(200);
    expect((await send({ "sec-fetch-site": "same-origin" })).status).toBe(200);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("returns the public fallback for unexpected provider errors", async () => {
    const response = await runRoute(new Request(url), Effect.fail(new Error("private provider detail")), {
      status: 502, code: "PROVIDER_FAILED", message: "Provider unavailable.",
    });
    expect(response.status).toBe(502);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({ code: "PROVIDER_FAILED", error: "Provider unavailable." });
  });

  it("rejects an unregistered mobile callback before contacting WorkOS", async () => {
    const handlers = MobileAuthRoute.options.server?.handlers;
    if (!handlers || typeof handlers === "function") throw new Error("Expected POST handlers.");
    const request = new Request("https://autopr.test/api/mobile/auth", {
      method: "POST",
      body: JSON.stringify({ action: "start", redirectUri: "autopr://other/callback" }),
    });
    expect(await handlers.POST?.({ request } as never)).toMatchObject({ status: 400 });
  });

  it("returns a weak ETag and answers 304 when If-None-Match matches", async () => {
    const payload = { repositories: [{ id: 1, name: "widget" }] };
    const first = await runRoute(
      new Request("https://autopr.test/api/github/repositories"),
      cachedJsonResponse(payload),
    );
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe(PRIVATE_REVALIDATE_CACHE_CONTROL);
    expect(first.headers.get("vary")).toBe("Cookie, Authorization, x-autopr-workos-access-token");
    const etag = first.headers.get("etag");
    expect(etag).toMatch(/^W\/"[A-Za-z0-9_-]+"$/);
    expect(await first.json()).toEqual(payload);

    const exact = await runRoute(
      new Request("https://autopr.test/api/github/repositories", { headers: { "if-none-match": etag! } }),
      cachedJsonResponse(payload),
    );
    expect(exact.status).toBe(304);
    expect(exact.headers.get("vary")).toBe(first.headers.get("vary"));
    expect(exact.headers.get("etag")).toBe(etag);
    expect(exact.headers.get("cache-control")).toBe(PRIVATE_REVALIDATE_CACHE_CONTROL);
    expect(await exact.text()).toBe("");

    const strongTag = etag!.slice(2);
    const listMatch = await runRoute(
      new Request("https://autopr.test/api/github/repositories", { headers: { "if-none-match": `W/"other", ${strongTag}` } }),
      cachedJsonResponse(payload),
    );
    expect(listMatch.status).toBe(304);

    const wildcard = await runRoute(
      new Request("https://autopr.test/api/github/repositories", { headers: { "if-none-match": "*" } }),
      cachedJsonResponse(payload),
    );
    expect(wildcard.status).toBe(304);

    const changed = await runRoute(
      new Request("https://autopr.test/api/github/repositories", { headers: { "if-none-match": etag! } }),
      cachedJsonResponse({ repositories: [{ id: 2, name: "other" }] }),
    );
    expect(changed.status).toBe(200);
    expect(changed.headers.get("etag")).not.toBe(etag);
  });
});
