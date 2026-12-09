import { afterEach, assert, describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Layer, Option } from "effect";
import { vi } from "vite-plus/test";

import { BoatApi } from "./boat";
import { liveBoatApiKey, withBoatCredentials, type BoatAccessToken } from "./boat-credentials";
import { SandboxError, SandboxProviderFailure } from "./errors";

const config = (env: Record<string, string>) => ConfigProvider.layer(ConfigProvider.fromUnknown(env));
const boatApi = (env: Record<string, string>) => BoatApi.layer.pipe(Layer.provideMerge(config(env)));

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

describe("Boat account choice", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.live("runs on the Boat key this server is set up with for users who did not bring their own", () => Effect.gen(function* () {
    const calls = stubBoat(() => Response.json({ sandbox: { id: "bx_1" } }));
    yield* create.pipe(withBoatCredentials(neverConnected));
    yield* create;
    assert.deepStrictEqual(calls, ["POST /sandboxes boat_server", "POST /sandboxes boat_server"]);
  }).pipe(Effect.provide(boatApi({ BOAT_API_KEY: "boat_server" }))));

  it.live("creates sandboxes on the user's own Boat account once they connect it", () => Effect.gen(function* () {
    const calls = stubBoat(() => Response.json({ sandbox: { id: "bx_1" } }));
    yield* create.pipe(withBoatCredentials(connected("boat_user")));
    assert.deepStrictEqual(calls, ["POST /sandboxes boat_user"]);
  }).pipe(Effect.provide(boatApi({ BOAT_API_KEY: "boat_server" }))));

  it.live("starts new sandboxes on the server's account after the user switches back, and still reaches the ones on their own", () => Effect.gen(function* () {
    const calls = stubBoat((path, key) =>
      path.startsWith("/sandboxes/mine-1") && key === "boat_user" ? found("mine-1") : Response.json({ sandbox: { id: "bx_2" } }));
    yield* Effect.gen(function* () {
      yield* create;
      yield* read("mine-1");
    }).pipe(withBoatCredentials(Effect.succeed(Option.some({ accessToken: "boat_user", expiresAt: Date.now() + 3_600_000, preferServer: true }))));
    assert.deepStrictEqual(calls, ["POST /sandboxes boat_server", "GET /sandboxes/mine-1 boat_user", "GET /sandboxes/mine-1 boat_user"]);
  }).pipe(Effect.provide(boatApi({ BOAT_API_KEY: "boat_server" }))));

  it.live("deletes and boots from a saved snapshot on whichever account holds it", () => Effect.gen(function* () {
    const calls = stubBoat((path, key) => {
      if (path === "/saved-snapshots/setup-1" && key === "boat_user") return Response.json({ snapshot: { name: "setup-1" } });
      if (path === "/sandboxes") return Response.json({ sandbox: { id: "bx_3" } });
      return Response.json({ error: "not_found" }, { status: 404 });
    });
    yield* Effect.gen(function* () {
      yield* BoatApi.use((api) => api.request("POST", "/sandboxes", { savedSnapshot: "setup-1", body: { from: "setup-1" } }));
      yield* BoatApi.use((api) =>
        api.request("DELETE", "/saved-snapshots/{name}", { params: { name: "setup-1" }, savedSnapshot: "setup-1" }));
    }).pipe(withBoatCredentials(Effect.succeed(Option.some({ accessToken: "boat_user", expiresAt: Date.now() + 3_600_000, preferServer: true }))));
    assert.deepStrictEqual(calls, [
      "GET /saved-snapshots/setup-1 boat_server",
      "GET /saved-snapshots/setup-1 boat_user",
      "POST /sandboxes boat_user",
      "DELETE /saved-snapshots/setup-1 boat_user",
    ]);
  }).pipe(Effect.provide(boatApi({ BOAT_API_KEY: "boat_server" }))));

  it.live("asks the user to connect Boat when this server has no Boat key", () => Effect.gen(function* () {
    const calls = stubBoat();
    const error = yield* Effect.flip(create.pipe(withBoatCredentials(neverConnected)));
    assert.strictEqual(error.message, "Connect your Boat account in Settings to use Boat sandboxes.");
    assert.deepStrictEqual(calls, []);
  }).pipe(Effect.provide(boatApi({}))));

  it.live("keeps reaching sandboxes the server key made before the user connected, and never reads a failed lookup as deleted", () => Effect.gen(function* () {
    let serverDown = false;
    const calls = stubBoat((path, key) => {
      if (key === "boat_server" && serverDown) return Response.json({ error: "internal" }, { status: 400 });
      if (path.startsWith("/sandboxes/old-1") && key === "boat_server") return found("old-1");
      if (path.startsWith("/sandboxes/new-1") && key === "boat_user") return found("new-1");
      return Response.json({ error: "sandbox_not_found" }, { status: 404 });
    });
    const user = connected("boat_user");
    yield* Effect.gen(function* () {
      yield* read("old-1");
      yield* BoatApi.use((api) => api.request("POST", "/sandboxes/{sandboxId}/stop", { sandboxId: "old-1" }));
      yield* BoatApi.use((api) => api.destroy("old-1"));
      yield* read("new-1");
      const gone = yield* Effect.flip(read("gone-1"));
      assert.strictEqual(gone.reason._tag, "SandboxNotFound");
    }).pipe(withBoatCredentials(user));
    serverDown = true;
    const unsure = yield* Effect.flip(read("flaky-1").pipe(withBoatCredentials(connected("boat_user"))));
    assert.notStrictEqual(unsure.reason._tag, "SandboxNotFound");

    assert.deepStrictEqual(calls, [
      "GET /sandboxes/old-1 boat_user",
      "GET /sandboxes/old-1 boat_server",
      "GET /sandboxes/old-1 boat_server",
      "POST /sandboxes/old-1/stop boat_server",
      "DELETE /sandboxes/old-1 boat_server",
      "GET /sandboxes/new-1 boat_user",
      "GET /sandboxes/new-1 boat_user",
      "GET /sandboxes/gone-1 boat_user",
      "GET /sandboxes/gone-1 boat_server",
      "GET /sandboxes/gone-1 boat_user",
      "GET /sandboxes/flaky-1 boat_user",
      "GET /sandboxes/flaky-1 boat_server",
    ]);
  }).pipe(Effect.provide(boatApi({ BOAT_API_KEY: "boat_server" }))));

  it.live("picks up a token another worker rotated before the next Boat call near expiry", () => Effect.gen(function* () {
    const calls = stubBoat(() => Response.json({ sandbox: { id: "bx_1" } }));
    let stored: BoatAccessToken = { accessToken: "boat_old", expiresAt: Date.now() + 11 * 60_000 };
    const source = Effect.sync(() => Option.some(stored));
    yield* Effect.gen(function* () {
      yield* create;
      stored = { accessToken: "boat_rotated", expiresAt: Date.now() + 11 * 60_000 };
      yield* BoatApi.use((api) => api.connect("bx_1")).pipe(Effect.ignore);
      stored = { accessToken: "boat_rotated_again", expiresAt: Date.now() + 3_600_000 };
      yield* create;
    }).pipe(withBoatCredentials(source));
    expect(calls[0]).toBe("POST /sandboxes boat_old");
    expect(calls[1]).toBe("GET /sandboxes/bx_1 boat_rotated");
    expect(calls.at(-1)).toBe("POST /sandboxes boat_rotated_again");
  }).pipe(Effect.provide(boatApi({}))));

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
