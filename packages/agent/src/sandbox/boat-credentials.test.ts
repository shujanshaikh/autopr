import { afterEach, assert, describe, expect, it } from "@effect/vitest";
import { Effect, Option } from "effect";
import { vi } from "vite-plus/test";

import { BoatApi, startBoatSandbox } from "./boat";
import { liveBoatApiKey, withBoatCredentials, type BoatAccessToken } from "./boat-credentials";
import { SandboxError, SandboxProviderFailure } from "./errors";

type Responder = (path: string, key: string) => Response;

function stubBoat(respond: Responder = () => Response.json({ error: "sandbox_not_found" }, { status: 404 })) {
  const calls: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const key = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    const path = url.pathname.replace("/api/v1", "");
    calls.push(`${init?.method ?? "GET"} ${path} ${key}`);
    return respond(path, key);
  }));
  return calls;
}

const found = (id: string) => Response.json({ sandbox: { id, state: "ready", createdAt: "2026-11-28T00:00:00Z" } });
const connected = (accessToken: string) => Effect.succeed(Option.some({ accessToken, expiresAt: Date.now() + 3_600_000 }));
const neverConnected = Effect.succeed(Option.none<BoatAccessToken>());
const read = (sandboxId: string) => BoatApi.use((api) => api.request("GET", "/sandboxes/{sandboxId}", { sandboxId }));
const create = BoatApi.use((api) => api.request("POST", "/sandboxes", { body: {} }));

describe("Boat account", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.live("runs every Boat call on the user's own Boat account", () => Effect.gen(function* () {
    const calls = stubBoat((path) => path === "/sandboxes" ? Response.json({ sandbox: { id: "bx_1" } }) : found("bx_1"));
    yield* Effect.gen(function* () {
      yield* create;
      yield* read("bx_1");
      yield* BoatApi.use((api) => api.destroy("bx_1"));
    }).pipe(withBoatCredentials(connected("boat_user")));
    assert.deepStrictEqual(calls, ["POST /sandboxes boat_user", "GET /sandboxes/bx_1 boat_user", "DELETE /sandboxes/bx_1 boat_user"]);
  }).pipe(Effect.provide(BoatApi.layer)));

  it.live("asks the user to connect Boat when they have not, without calling Boat", () => Effect.gen(function* () {
    const calls = stubBoat();
    const never = yield* Effect.flip(create.pipe(withBoatCredentials(neverConnected)));
    const anonymous = yield* Effect.flip(create);
    assert.strictEqual(never.message, "Connect your Boat account in Settings to use Boat sandboxes.");
    assert.strictEqual(anonymous.reason._tag, "SandboxRefused");
    assert.deepStrictEqual(calls, []);
  }).pipe(Effect.provide(BoatApi.layer)));

  it.live("reports a missing sandbox as not found and a failed lookup as a provider failure", () => Effect.gen(function* () {
    stubBoat((path) => path.startsWith("/sandboxes/gone-1")
      ? Response.json({ error: "sandbox_not_found" }, { status: 404 })
      : Response.json({ error: "internal" }, { status: 400 }));
    const gone = yield* Effect.flip(read("gone-1").pipe(withBoatCredentials(connected("boat_user"))));
    const unsure = yield* Effect.flip(read("flaky-1").pipe(withBoatCredentials(connected("boat_user"))));
    assert.strictEqual(gone.reason._tag, "SandboxNotFound");
    assert.notStrictEqual(unsure.reason._tag, "SandboxNotFound");
  }).pipe(Effect.provide(BoatApi.layer)));

  it.live("picks up a token another worker rotated before the next Boat call near expiry", () => Effect.gen(function* () {
    const calls = stubBoat((path) => path.endsWith("/commands")
      ? Response.json({ stdout: "", stderr: "", exitCode: 44 })
      : Response.json({ sandbox: { id: "bx_1" } }));
    let stored: BoatAccessToken = { accessToken: "boat_old", expiresAt: Date.now() + 11 * 60_000 };
    const source = Effect.sync(() => Option.some(stored));
    yield* Effect.gen(function* () {
      yield* create;
      stored = { accessToken: "boat_rotated", expiresAt: Date.now() + 11 * 60_000 };
      yield* read("bx_1");
      const box = yield* BoatApi.use((api) => api.connect({ id: "bx_1", state: "ready" }));
      expect(calls).toHaveLength(2);
      stored = { accessToken: "boat_rotated_while_connected", expiresAt: Date.now() + 11 * 60_000 };
      assert.strictEqual(yield* Effect.promise(() => box.files.exists("/home/user/file")), false);
      stored = { accessToken: "boat_rotated_again", expiresAt: Date.now() + 3_600_000 };
      yield* create;
    }).pipe(withBoatCredentials(source));
    expect(calls).toEqual([
      "POST /sandboxes boat_old",
      "GET /sandboxes/bx_1 boat_rotated",
      "POST /sandboxes/bx_1/commands boat_rotated_while_connected",
      "POST /sandboxes boat_rotated_again",
    ]);
  }).pipe(Effect.provide(BoatApi.layer)));

  it.live("renews and wakes a machine with the token another worker just rotated", () => Effect.gen(function* () {
    const calls = stubBoat((_, key) => key === "boat_old"
      ? Response.json({ error: "unauthorized" }, { status: 401 })
      : Response.json({ sandbox: { id: "bx_1", state: calls.length > 3 ? "ready" : "archived" } }));
    let stored: BoatAccessToken = { accessToken: "boat_old", expiresAt: Date.now() + 5 * 60_000 };
    yield* Effect.gen(function* () {
      yield* Effect.flip(read("bx_1"));
      stored = { accessToken: "boat_rotated", expiresAt: Date.now() + 3_600_000 };
      yield* startBoatSandbox("bx_1");
    }).pipe(withBoatCredentials(Effect.sync(() => Option.some(stored))));
    expect(calls).toEqual([
      "GET /sandboxes/bx_1 boat_old",
      "PATCH /sandboxes/bx_1 boat_rotated",
      "POST /sandboxes/bx_1/resume boat_rotated",
      "GET /sandboxes/bx_1 boat_rotated",
    ]);
  }).pipe(Effect.provide(BoatApi.layer)));

  it("asks the token store only near expiry, shares one request, and keeps the token when the store fails", async () => {
    let now = 0;
    let calls = 0;
    let fail = false;
    const source = Effect.suspend(() => {
      calls += 1;
      if (fail) return Effect.fail(new SandboxError({ reason: new SandboxProviderFailure({ message: "down" }) }));
      return Effect.succeed(Option.some({ accessToken: `boat_${calls + 1}`, expiresAt: now + 3_600_000 }));
    });
    const key = liveBoatApiKey(source, { accessToken: "boat_1", expiresAt: 20 * 60_000 }, () => now);

    await key.ensureFresh();
    assert.strictEqual(calls, 0);
    assert.strictEqual(key.current(), "boat_1");

    now = 9 * 60_000;
    await Promise.all([key.ensureFresh(), key.ensureFresh()]);
    assert.strictEqual(calls, 1);
    assert.strictEqual(key.current(), "boat_2");

    now += 50 * 60_000;
    fail = true;
    await key.ensureFresh();
    assert.strictEqual(calls, 2);
    assert.strictEqual(key.current(), "boat_2");
  });
});
