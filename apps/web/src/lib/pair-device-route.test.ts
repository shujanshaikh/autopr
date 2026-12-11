import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  user: null as { id: string; email: string } | null,
  approve: vi.fn(),
}));

vi.mock("@workos/authkit-tanstack-react-start", () => ({ getAuth: async () => ({ user: mocks.user }) }));
vi.mock("convex/nextjs", async (importOriginal) => ({
  ...await importOriginal<typeof import("convex/nextjs")>(),
  fetchMutation: mocks.approve,
}));
vi.mock("#/lib/server-token", async () => {
  const { Effect, Redacted } = await import("effect");
  return { signServerToken: () => Effect.succeed(Redacted.make("server-token")) };
});

import { Route } from "#/routes/api/devices/pair";

const body = { code: "8SRA-G9ZK", name: "Studio" };

async function pair(headers: Record<string, string> = {}, sent: unknown = body) {
  const handlers = Route.options.server?.handlers;
  if (!handlers || typeof handlers === "function") throw new Error("Expected handlers.");
  const response = await handlers.POST?.({
    request: new Request("http://autopr.test/api/devices/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(sent),
    }),
  } as never);
  if (!(response instanceof Response)) throw new Error("Expected a response.");
  return { status: response.status, body: await response.json() as { code?: string; error?: string } };
}

beforeEach(() => {
  vi.stubEnv("VITE_CONVEX_URL", "https://autopr-test.convex.cloud");
  mocks.user = { id: "user-1", email: "dev@example.test" };
  mocks.approve.mockReset().mockResolvedValue(null);
});
afterEach(() => vi.unstubAllEnvs());

describe("POST /api/devices/pair", () => {
  it("approves the code for the signed-in browser session", async () => {
    expect(await pair()).toMatchObject({ status: 200 });
    expect(mocks.approve).toHaveBeenCalledWith(
      expect.anything(),
      { authorId: "user-1", accountLabel: "dev@example.test", ...body },
      expect.objectContaining({ token: "server-token" }),
    );
  });

  it("refuses a bearer token without a session and says nothing about the code", async () => {
    mocks.user = null;
    for (const headers of [{}, { Authorization: "Bearer stolen" }, { "x-autopr-workos-access-token": "stolen" }] as Record<string, string>[]) {
      expect(await pair(headers)).toEqual({ status: 401, body: { code: "UNAUTHORIZED", error: "Unauthorized" } });
    }
    expect(mocks.approve).not.toHaveBeenCalled();
  });

  it("refuses the content types another site can send without a preflight", async () => {
    for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data", "text/plain;application/json"]) {
      expect(await pair({ "Content-Type": type })).toMatchObject({ status: 400 });
    }
    expect(mocks.approve).not.toHaveBeenCalled();
  });

  it("passes on the backend's sentence, and its own when there is none", async () => {
    mocks.approve.mockRejectedValueOnce(new ConvexError({ code: "PAIRING_CODE_INVALID", message: "This pairing code expired." }));
    expect(await pair()).toEqual({ status: 409, body: { code: "PAIRING_CODE_INVALID", error: "This pairing code expired." } });

    mocks.approve.mockRejectedValueOnce(new ConvexError({ code: "UNAUTHORIZED" }));
    expect(await pair()).toEqual({ status: 409, body: { code: "UNAUTHORIZED", error: "Could not pair the device. Try again." } });

    mocks.approve.mockRejectedValueOnce(new Error("[Request ID: 1] Server Error"));
    expect(await pair()).toEqual({ status: 500, body: { code: "PAIRING_FAILED", error: "Could not pair the device. Try again." } });
  });
});
