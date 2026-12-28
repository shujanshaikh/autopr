import { assert, describe, expect, it } from "@effect/vitest";
import { Clock, Effect, Fiber, Layer, Option } from "effect";
import { vi } from "vite-plus/test";

import { advance } from "../test/sandboxes";
import { BoatApi, type BoatMethod, type BoatRequest } from "./boat";
import { withBoatCredentials } from "./boat-credentials";
import { SandboxError, SandboxNotFound, SandboxProviderFailure } from "./errors";
import type { SdkSandboxHandle } from "./handle";
import { Sandboxes } from "./sandboxes";

type Call = { method: BoatMethod; path: string; options: BoatRequest };

function fakeBoat(initial: Record<string, { state: string; labels?: Record<string, string> }> = {}) {
  const sandboxes = new Map(Object.entries(initial).map(([id, sandbox]) => [id, { id, name: id, ...sandbox }]));
  const calls: Call[] = [];
  const reads = new Map<string, Array<string>>();
  const connects: string[] = [];
  const destroyed: string[] = [];
  let created = 0;
  let snapshotReads: string[] = ["saving", "ready"];
  let failConnect = false;
  let forkError: string | undefined;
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
      if (forkError) return Effect.fail(new SandboxError({ sandboxId: id, reason: new SandboxProviderFailure({ message: forkError }) }));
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
    if (method === "PATCH") return Effect.succeed({ ok: true });
    if (method === "POST" && path === "/sandboxes/{sandboxId}/host") {
      return Effect.succeed({ url: `https://${id}-${String(body.port)}.on.boat.dev?_token=secret` });
    }
    return Effect.fail(new SandboxError({ sandboxId: id, reason: new SandboxProviderFailure({ message: `${method} ${path}` }) }));
  });

  const layer = Sandboxes.layerNoDeps.pipe(Layer.provide(Layer.succeed(BoatApi, BoatApi.of({
    request,
    connect: ({ id: sandboxId }) => Effect.suspend(() => {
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
    failFork: (message: string) => {
      forkError = message;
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
  it.effect("creates a private sandbox without the account's environment and waits until it runs", () => {
    const boat = fakeBoat();
    return Effect.gen(function* () {
      const sandboxes = yield* Sandboxes;
      const handle = yield* sandboxes.create({ name: "autopr-widget", labels: { autoprProject: "p1" }, snapshot: "setup-1" });

      assert.strictEqual(handle.id, "boat-1");
      expect(handle.labels).toEqual({ autoprProject: "p1" });
      expect(boat.posted("/sandboxes")[0]!.options.body).toEqual({
        noEnv: true,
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

  it.effect("notices a machine that boots quickly without waiting out a long poll", () => {
    const boat = fakeBoat({ quick: { state: "provisioning" } });
    boat.reads.set("quick", ["provisioning", "provisioning", "ready"]);
    return Effect.gen(function* () {
      const sandboxes = yield* Sandboxes;
      const quick = yield* Effect.forkChild(sandboxes.start("quick"));
      yield* advance(300);
      assert.strictEqual((yield* Fiber.join(quick)).id, "quick");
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
      expect(boat.posted("/sandboxes/{sandboxId}/fork")[0]!.options.body).toEqual({ noEnv: true, visibility: "private", monitoring: false, ttlSeconds: 120 });
      assert.strictEqual(yield* sandboxes.hostPort("boat-a", 7681), "https://boat-a-7681.on.boat.dev?_token=secret");
    }).pipe(Effect.provide(boat.layer));
  });
});

describe("forking a Boat machine", () => {
  it.effect("forks a stopped machine at once, without starting it, and labels the copy", () => {
    const boat = fakeBoat({ "boat-a": { state: "archived" } });
    boat.snapshotsAfter("boat-a", 1_000);
    return Effect.gen(function* () {
      const fork = yield* Sandboxes.use((sandboxes) => sandboxes.fork("boat-a", { labels: { autoprProject: "p1" } }));
      assert.strictEqual(fork.id, "boat-a-fork");
      expect(boat.posted("/sandboxes/{sandboxId}/resume")).toEqual([]);
      expect(boat.posted("/sandboxes/{sandboxId}/fork")[0]!.options.body).toMatchObject({ labels: { autoprProject: "p1" } });
    }).pipe(Effect.provide(boat.layer));
  });

  it.effect("accepts a snapshot that is recent enough for the caller", () => {
    const boat = fakeBoat({ "boat-a": { state: "idle" } });
    boat.snapshotsAfter("boat-a", 1_000);
    return Effect.gen(function* () {
      yield* advance(120_000);
      const fork = yield* Sandboxes.use((sandboxes) => sandboxes.fork("boat-a", { since: 30_000 }));
      assert.strictEqual(fork.id, "boat-a-fork");
    }).pipe(Effect.provide(boat.layer));
  });

  it.effect("reports a machine whose disk Boat has expired as gone", () => {
    const boat = fakeBoat({ "boat-a": { state: "archived" } });
    boat.failFork("Boat request failed (HTTP 409 snapshot_data_expired): conflict.");
    return Effect.gen(function* () {
      const error = yield* Effect.flip(Sandboxes.use((sandboxes) => sandboxes.fork("boat-a")));
      assert.strictEqual(error.reason._tag, "SandboxNotFound");
    }).pipe(Effect.provide(boat.layer));
  });
});

describe("Boat provider for Sandbox SDK", () => {
  it.effect("tells a plan that cannot save snapshots apart from every other failed save", () => {
    const save = (respond: () => Promise<Response>) => Effect.acquireUseRelease(
      Effect.sync(() => vi.spyOn(globalThis, "fetch").mockImplementation(respond)),
      () => Sandboxes.use((sandboxes) => sandboxes.snapshot("boat-a", "setup-1")).pipe(
        Effect.flip,
        Effect.map((error) => error.reason._tag),
        Effect.provide(Sandboxes.layer),
        withBoatCredentials(Effect.succeed(Option.some({ accessToken: "token", expiresAt: Number.MAX_SAFE_INTEGER }))),
      ),
      (fetch) => Effect.sync(() => fetch.mockRestore()),
    );
    const refuse = (status: number, error: string) => save(async () => Response.json({ error, message: `Refused: ${error}.` }, { status }));
    return Effect.gen(function* () {
      assert.strictEqual(yield* refuse(403, "plan_required"), "SandboxPlanRequired");
      assert.strictEqual(yield* refuse(403, "trial_saved_snapshots_not_allowed"), "SandboxPlanRequired");

      assert.strictEqual(yield* refuse(403, "org_suspended"), "SandboxProviderFailure");
      assert.strictEqual(yield* refuse(401, "unauthorized"), "SandboxProviderFailure");
      assert.strictEqual(yield* refuse(402, "credit_required"), "SandboxRateLimited");
      assert.strictEqual(yield* refuse(409, "save_in_progress"), "SandboxProviderFailure");
      assert.strictEqual(yield* refuse(429, "rate_limited"), "SandboxRateLimited");
      assert.strictEqual(yield* refuse(503, "service_unavailable"), "SandboxProviderFailure");
      assert.strictEqual(yield* save(() => Promise.reject(new TypeError("fetch failed"))), "SandboxProviderFailure");
    });
  });

  const onBoat = <A, E>(respond: (request: string) => Response, effect: Effect.Effect<A, E, Sandboxes>) => {
    const requests: string[] = [];
    return Effect.acquireUseRelease(
      Effect.sync(() => vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
        const { pathname } = new URL(input instanceof Request ? input.url : input.toString());
        const request = `${init?.method ?? "GET"} ${pathname.replace("/api/v1", "")}`;
        requests.push(request);
        return respond(request);
      })),
      () => effect.pipe(
        Effect.provide(Sandboxes.layer),
        withBoatCredentials(Effect.succeed(Option.some({ accessToken: "token", expiresAt: Number.MAX_SAFE_INTEGER }))),
      ),
      (fetch) => Effect.sync(() => fetch.mockRestore()),
    ).pipe(Effect.map((value) => ({ value, requests })));
  };

  it.effect("attaches to sandboxes Autopr created through Boat's API, not only SDK-named ones, and reads the machine once", () => {
    const createdAt = "2026-11-28T21:06:41.829Z";
    const respond = () => Response.json({
      sandbox: { id: "bx_1", name: "autopr-p1", state: "idle", labels: { "autopr-project-id": "p1" }, createdAt },
    });
    return Effect.gen(function* () {
      const inspected = yield* onBoat(respond, Sandboxes.use((sandboxes) => sandboxes.inspect("bx_1")));
      expect(inspected.requests).toEqual(["GET /sandboxes/bx_1"]);
      expect(inspected.value).toMatchObject({ id: "bx_1", name: "autopr-p1", labels: { "autopr-project-id": "p1" } });

      const connected = yield* onBoat(respond, Sandboxes.use((sandboxes) => sandboxes.connect({ sandboxId: "bx_1" })));
      expect(connected.requests).toEqual(["PATCH /sandboxes/bx_1"]);
      expect(connected.value.sdk.id).toBe("bx_1");
      expect(connected.value.sdk.labels).toEqual({ "autopr-project-id": "p1" });
      expect(yield* Effect.promise(() => connected.value.sdk.usage())).toMatchObject({ createdAt: Date.parse(createdAt) });
    });
  });

  it.live("tells a machine Boat deleted apart from a Boat outage when it connects", () => Effect.gen(function* () {
    const connect = (respond: (request: string) => Response) =>
      onBoat(respond, Effect.flip(Sandboxes.use((sandboxes) => sandboxes.connect({ sandboxId: "bx_1" }))));
    const refuse = (status: number, error: string) => Response.json({ error }, { status });
    const running = () => Response.json({ sandbox: { id: "bx_1", state: "ready" } });

    const deleted = yield* connect(() => refuse(404, "sandbox_not_found"));
    const deletedAfterRead = yield* connect((request) => request.startsWith("GET") ? running() : refuse(404, "sandbox_not_found"));
    const outage = yield* connect(() => refuse(503, "service_unavailable"));

    assert.strictEqual(deleted.value.reason._tag, "SandboxNotFound");
    assert.strictEqual(deletedAfterRead.value.reason._tag, "SandboxNotFound");
    assert.strictEqual(outage.value.reason._tag, "SandboxProviderFailure");
    expect(deleted.requests).toEqual([RENEW, READ]);
    expect(outage.requests.filter((request) => request.startsWith("POST"))).toEqual([]);
  }));

  const RENEW = "PATCH /sandboxes/bx_1";
  const READ = "GET /sandboxes/bx_1";
  const RESUME = "POST /sandboxes/bx_1/resume";
  const refused = (status: number, error: string) => () => Response.json({ error }, { status });
  const notRunning = refused(409, "sandbox_not_running");

  const machine = (reported: string[], renewals: Array<() => Response> = []) => {
    let states = reported;
    return (request: string) => {
      const renewal = request === RENEW && renewals.shift();
      if (renewal) return renewal();
      if (request === RESUME) {
        if (states[0] === "archiving") return refused(409, "sandbox_stopping")();
        states = ["provisioning", "ready"];
      }
      const state = request === READ && states.length > 1 ? states.shift() : states[0];
      return Response.json({ sandbox: { id: "bx_1", state } });
    };
  };

  it.live.each<[string, string[], Array<() => Response>, string[]]>([
    ["running", ["ready"], [], [RENEW]],
    ["running, when the first renewal fails", ["ready"], [refused(503, "service_unavailable")], [RENEW, READ, RENEW]],
    ["running, when the renewal reports no state", ["ready"], [() => Response.json({ sandbox: { id: "bx_1" } })], [RENEW, READ, RENEW]],
    ["stopped", ["archived"], [], [RENEW, RESUME, READ, READ]],
    ["stopped, when the renewal is refused", ["archived"], [notRunning], [RENEW, READ, RESUME, READ, READ]],
    ["stopping", ["archiving", "archiving", "archived"], [], [RENEW, READ, READ, READ, RESUME, READ, READ]],
    ["stopping, when the renewal is refused", ["archiving", "archived"], [notRunning], [RENEW, READ, READ, RESUME, READ, READ]],
    ["starting", ["provisioning", "ready"], [], [RENEW, READ, READ]],
    ["starting, when the renewal is refused", ["provisioning", "provisioning", "ready"], [notRunning], [RENEW, READ, READ, READ]],
  ])("connects to a machine that is %s", ([, states, renewals, requests]) => Effect.gen(function* () {
    const connected = yield* onBoat(machine(states, renewals), Sandboxes.use((sandboxes) => sandboxes.connect({ sandboxId: "bx_1" })));
    expect(connected.requests).toEqual(requests);
    expect(connected.value.sdk.id).toBe("bx_1");
  }));

  it.effect.each(["ready", "archived", "archiving", "provisioning"])("only reads a machine that is %s when it inspects it or asks for its status", (state) => Effect.gen(function* () {
    const passive = Sandboxes.use((sandboxes) => Effect.andThen(sandboxes.status("bx_1"), Effect.exit(sandboxes.inspect("bx_1"))));
    expect((yield* onBoat(machine([state]), passive)).requests).toEqual([READ, READ]);
  }));
});
