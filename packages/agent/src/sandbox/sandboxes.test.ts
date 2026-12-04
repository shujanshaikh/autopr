import { assert, describe, expect, it } from "@effect/vitest";
import { Clock, Effect, Fiber, Layer, Stream } from "effect";
import { vi } from "vite-plus/test";

import { advance } from "../test/sandboxes";
import { attachableBoat, BoatApi, type BoatMethod, type BoatRequest } from "./boat";
import { SandboxError, SandboxNotFound, SandboxProviderFailure } from "./errors";
import type { SdkSandboxHandle } from "./handle";
import { Sandboxes } from "./sandboxes";

type Call = { method: BoatMethod; path: string; options: BoatRequest };

const MACHINE_ENV = { BASH_ENV: "/home/user/.autopr/env" };

function fakeBoat(initial: Record<string, { state: string; labels?: Record<string, string> }> = {}) {
  const sandboxes = new Map(Object.entries(initial).map(([id, sandbox]) => [id, { id, name: id, ...sandbox }]));
  const calls: Call[] = [];
  const reads = new Map<string, Array<string>>();
  const connects: string[] = [];
  const destroyed: string[] = [];
  let created = 0;
  let snapshotReads: string[] = ["saving", "ready"];
  let failConnect = false;
  let bootState = "idle";
  const snapshotReadsLeft = new Map<string, number>();

  const notFound = (sandboxId?: string) =>
    new SandboxError({ sandboxId, reason: new SandboxNotFound({ message: "not found" }) });

  const request = (method: BoatMethod, path: string, options: BoatRequest = {}) => Effect.suspend((): Effect.Effect<unknown, SandboxError> => {
    calls.push({ method, path, options });
    const id = options.sandboxId ?? "";
    const body = (options.body ?? {}) as Record<string, unknown>;
    if (method === "POST" && path === "/sandboxes") {
      created += 1;
      const sandbox = { id: `boat-${created}`, name: typeof body.name === "string" ? body.name : "", state: "provisioned", labels: body.labels as Record<string, string> };
      sandboxes.set(sandbox.id, sandbox);
      reads.set(sandbox.id, [bootState]);
      return Effect.succeed({ sandbox });
    }
    if (method === "POST" && path === "/sandboxes/{sandboxId}/fork") {
      const sandbox = { id: `${id}-fork`, name: "fork", state: "provisioned", labels: {} };
      sandboxes.set(sandbox.id, sandbox);
      reads.set(sandbox.id, ["ready"]);
      return Effect.succeed({ sandbox });
    }
    if (method === "POST" && path === "/saved-snapshots") return Effect.succeed({ status: "saving" });
    if (method === "GET" && path === "/saved-snapshots/{name}") {
      const status = snapshotReads.shift() ?? "ready";
      return Effect.succeed({ snapshot: { status, error: status === "failed" ? "disk full" : undefined } });
    }
    const sandbox = sandboxes.get(id);
    if (!sandbox) return Effect.fail(notFound(id));
    if (method === "GET" && path === "/sandboxes/{sandboxId}") {
      const next = reads.get(id)?.shift();
      if (next) sandbox.state = next;
      return Effect.succeed({ sandbox });
    }
    if (method === "GET" && path === "/sandboxes/{sandboxId}/snapshots/latest") {
      const pending = snapshotReadsLeft.get(id) ?? 0;
      snapshotReadsLeft.set(id, pending - 1);
      return Effect.map(Clock.currentTimeMillis, (now) => ({
        snapshot: { createdAt: new Date(pending <= 0 ? now : now - 60_000).toISOString() },
      }));
    }
    if (method === "POST" && path === "/sandboxes/{sandboxId}/resume") {
      sandbox.state = "provisioning";
      reads.set(id, ["provisioning", "ready"]);
      return Effect.succeed({ ok: true });
    }
    if (method === "POST" && path === "/sandboxes/{sandboxId}/stop") {
      reads.set(id, ["archiving", "archived"]);
      return Effect.succeed({ ok: true });
    }
    if (method === "PATCH") return Effect.succeed({ ok: true });
    if (method === "GET" && path === "/sandboxes/{sandboxId}/usage") return Effect.succeed({ seconds: 90, dollars: 0.0009, running: true });
    if (method === "POST" && path === "/sandboxes/{sandboxId}/host") {
      return Effect.succeed({ url: `https://${id}-${String(body.port)}.on.boat.dev?_token=secret` });
    }
    return Effect.fail(new SandboxError({ sandboxId: id, reason: new SandboxProviderFailure({ message: `${method} ${path}` }) }));
  });

  const layer = Sandboxes.layerNoDeps.pipe(Layer.provide(Layer.succeed(BoatApi, BoatApi.of({
    request,
    lines: () => Stream.empty,
    connect: (sandboxId) => Effect.suspend(() => {
      connects.push(sandboxId);
      if (failConnect) return Effect.fail(new SandboxError({ sandboxId, reason: new SandboxProviderFailure({ message: "no route" }) }));
      return Effect.succeed({ id: sandboxId, labels: {} } as unknown as SdkSandboxHandle);
    }),
    destroy: (sandboxId) => Effect.sync(() => {
      destroyed.push(sandboxId);
      sandboxes.delete(sandboxId);
    }),
  }))));

  return {
    layer,
    calls,
    connects,
    destroyed,
    reads,
    sandboxes,
    snapshotStatuses: (statuses: string[]) => {
      snapshotReads = statuses;
    },
    failConnect: () => {
      failConnect = true;
    },
    failBoot: () => {
      bootState = "error";
    },
    snapshotsAfter: (sandboxId: string, reads: number) => {
      snapshotReadsLeft.set(sandboxId, reads);
    },
    posted: (path: string) => calls.filter((call) => call.method === "POST" && call.path === path),
  };
}

describe("Sandboxes on Boat", () => {
  it.effect("creates a private sandbox with no keys in its environment and waits until it runs", () => {
    const boat = fakeBoat();
    return Effect.gen(function* () {
      const sandboxes = yield* Sandboxes;
      const handle = yield* sandboxes.create({ name: "autopr-widget", labels: { autoprProject: "p1" }, snapshot: "setup-1" });

      assert.strictEqual(handle.id, "boat-1");
      expect(handle.labels).toEqual({ autoprProject: "p1" });
      expect(boat.posted("/sandboxes")[0]!.options.body).toEqual({
        noEnv: true,
        env: MACHINE_ENV,
        visibility: "private",
        monitoring: false,
        snapshots: true,
        ttlSeconds: 120,
        name: "autopr-widget",
        labels: { autoprProject: "p1" },
        from: "setup-1",
      });
      expect(boat.connects).toEqual(["boat-1"]);
    }).pipe(Effect.provide(boat.layer));
  });

  it.effect("deletes a new sandbox that never starts", () => {
    const boat = fakeBoat();
    boat.failBoot();
    return Effect.gen(function* () {
      const error = yield* Effect.flip(Sandboxes.use((sandboxes) => sandboxes.create({})));
      assert.strictEqual(error.reason._tag, "SandboxRuntimeNotStartedError");
      expect(boat.destroyed).toEqual(["boat-1"]);
      expect(boat.connects).toEqual([]);
    }).pipe(Effect.provide(boat.layer));
  });

  it.effect("resumes a stopped sandbox with the idle timer and a key-free environment, and waits for it", () => {
    const boat = fakeBoat({ "boat-a": { state: "archived" } });
    return Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(Sandboxes.use((sandboxes) => sandboxes.start("boat-a")));
      yield* advance(4_000);
      const handle = yield* Fiber.join(fiber);

      assert.strictEqual(handle.id, "boat-a");
      expect(boat.posted("/sandboxes/{sandboxId}/resume")[0]!.options.body).toEqual({ ttlSeconds: 120, env: MACHINE_ENV });
      assert.strictEqual(boat.sandboxes.get("boat-a")!.state, "ready");
    }).pipe(Effect.provide(boat.layer));
  });

  it.effect("shares one connection across concurrent connects and keeps it awake by renewing the idle timer", () => {
    const boat = fakeBoat({ "boat-a": { state: "idle" } });
    return Effect.gen(function* () {
      const sandboxes = yield* Sandboxes;
      const [first] = yield* Effect.all([
        sandboxes.connect({ sandboxId: "boat-a" }),
        sandboxes.connect({ sandboxId: "boat-a" }),
        sandboxes.session({ sandboxId: "boat-a", workDir: "/home/user/repo" }),
      ], { concurrency: "unbounded" });
      expect(boat.connects).toEqual(["boat-a"]);

      yield* first.sandbox.keepAlive;
      expect(boat.calls.at(-1)).toMatchObject({ method: "PATCH", options: { sandboxId: "boat-a", body: { ttlSeconds: 120 } } });
    }).pipe(Effect.provide(boat.layer));
  });

  it.effect("forks a machine only from a snapshot started after the fork was asked for, and hosts ports", () => {
    const boat = fakeBoat({ "boat-a": { state: "idle" } });
    boat.snapshotsAfter("boat-a", 2);
    return Effect.gen(function* () {
      const sandboxes = yield* Sandboxes;
      const forking = yield* Effect.forkChild(sandboxes.fork("boat-a"));
      yield* advance(2_000);
      expect(boat.posted("/sandboxes/{sandboxId}/fork")).toEqual([]);
      yield* advance(4_000);
      const fork = yield* Fiber.join(forking);
      assert.strictEqual(fork.id, "boat-a-fork");
      expect(boat.posted("/sandboxes/{sandboxId}/fork")[0]!.options.body).toEqual({ noEnv: true, env: MACHINE_ENV, visibility: "private", monitoring: false, ttlSeconds: 120 });
      assert.strictEqual(yield* sandboxes.hostPort("boat-a", 7681), "https://boat-a-7681.on.boat.dev?_token=secret");
      expect(yield* sandboxes.usage("boat-a")).toEqual({ seconds: 90, dollars: 0.0009, running: true });
    }).pipe(Effect.provide(boat.layer));
  });
});

describe("Boat provider for Sandbox SDK", () => {
  it("attaches to sandboxes Autopr created through Boat's API, not only SDK-named ones", async () => {
    const request = vi.fn(async () => ({
      sandbox: { id: "bx_1", name: "autopr-p1", state: "idle", labels: { "autopr-project-id": "p1" }, createdAt: "2026-11-28T21:06:41.829Z" },
    }));
    const base = {
      api: { request },
      connect: async () => {
        throw new Error("Sandbox has no valid SDK metadata");
      },
    } as unknown as Parameters<typeof attachableBoat>[0];

    expect(await attachableBoat(base).connect("bx_1")).toEqual({
      id: "bx_1",
      labels: { "autopr-project-id": "p1" },
      state: "running",
      createdAt: Date.parse("2026-11-28T21:06:41.829Z"),
    });
    expect(request).toHaveBeenCalledWith("GET", "/sandboxes/{sandboxId}", { params: { sandboxId: "bx_1" } });
  });
});
