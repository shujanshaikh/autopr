import { assert, describe, expect, it } from "@effect/vitest";
import { SandboxError as SdkError, type Capability, type Sandbox } from "@opencoredev/sandbox-sdk";
import { memory } from "@opencoredev/sandbox-sdk/memory";
import type { Provider } from "@opencoredev/sandbox-sdk/provider";
import { Effect, Fiber, Layer } from "effect";
import { vi } from "vite-plus/test";

import { advance } from "../test/sandboxes";
import { SdkProviders, SdkSandboxes, startSdkSandbox, stopSdkSandbox } from "./sdk-runtime";

function boatWith(states: string[], fields: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const request = vi.fn(async (method: string, path: string) => {
    calls.push(`${method} ${path.replace("/sandboxes/{sandboxId}", "")}`.trim());
    if (method !== "GET") return {};
    return { sandbox: { ...fields, state: states.shift() ?? "ready" } };
  });
  const box = { id: "boat-1", labels: {}, native: { request } } as unknown as Sandbox<unknown, Capability>;
  return { box, calls, states };
}

const settle = <A, E>(effect: Effect.Effect<A, E>) => Effect.gen(function* () {
  const fiber = yield* Effect.forkChild(effect);
  yield* advance(20_000);
  return yield* Fiber.join(fiber);
});

describe("Boat lifecycle", () => {
  it.effect("stops and resumes Boat through its API, waiting for each to finish", () => Effect.gen(function* () {
    const boat = boatWith(["ready", "archiving", "archived"]);
    yield* settle(stopSdkSandbox("boat", boat.box));
    expect(boat.calls).toEqual(["GET", "POST /stop", "GET", "GET"]);

    boat.calls.length = 0;
    boat.states.push("archiving", "archived", "provisioning", "ready");
    yield* settle(startSdkSandbox("boat", boat.box));
    expect(boat.calls).toEqual(["GET", "GET", "POST /resume", "GET", "GET"]);
  }));

  it.effect("stops a running Boat sandbox that reports null stop fields", () => Effect.gen(function* () {
    const boat = boatWith(["ready", "archived"], { stop: null, status: null });
    yield* settle(stopSdkSandbox("boat", boat.box));
    expect(boat.calls).toEqual(["GET", "POST /stop", "GET"]);

    const saving = boatWith(["ready", "archiving", "archiving"], { stop: { status: null } });
    saving.states.push("archived");
    yield* settle(stopSdkSandbox("boat", saving.box));
    expect(saving.calls).toEqual(["GET", "POST /stop", "GET", "GET", "GET"]);
  }));

  it.effect("does not resume a Boat sandbox that is already running or starting", () => Effect.gen(function* () {
    const running = boatWith(["ready"]);
    yield* settle(startSdkSandbox("boat", running.box));
    expect(running.calls).toEqual(["GET"]);

    const starting = boatWith(["init", "provisioning", "ready"]);
    yield* settle(startSdkSandbox("boat", starting.box));
    expect(starting.calls).not.toContain("POST /resume");
  }));

  it.effect("waits out a Boat stop already in progress without stopping again", () => Effect.gen(function* () {
    const boat = boatWith(["archiving", "archiving", "archived"]);
    yield* settle(stopSdkSandbox("boat", boat.box));
    expect(boat.calls).toEqual(["GET", "GET", "GET"]);

    const stopped = boatWith(["archived"]);
    yield* settle(stopSdkSandbox("boat", stopped.box));
    expect(stopped.calls).toEqual(["GET"]);
  }));

  it.effect("fails with a typed timeout when Boat never finishes a stop", () => Effect.gen(function* () {
    const boat = boatWith(Array.from({ length: 200 }, () => "archiving"));
    const stopping = yield* Effect.forkChild(stopSdkSandbox("boat", boat.box));
    yield* advance(3 * 60_000 + 2_000, 2_000);

    const error = yield* Effect.flip(Fiber.join(stopping));
    assert.strictEqual(error.reason._tag, "SandboxTimeout");
    assert.strictEqual(error.message, "Boat did not stop the sandbox within 3 minutes.");
    expect(boat.calls).not.toContain("POST /stop");
  }));

  it.effect("reports a Boat sandbox deleted mid-wait as not started", () => Effect.gen(function* () {
    const box = {
      id: "boat-gone",
      labels: {},
      native: { request: vi.fn(async () => { throw new SdkError("gone", { code: "not_found" }); }) },
    } as unknown as Sandbox<unknown, Capability>;

    const error = yield* Effect.flip(stopSdkSandbox("boat", box));

    expect(error.reason).toMatchObject({ _tag: "SandboxRuntimeNotStartedError", code: "SANDBOX_RUNTIME_NOT_STARTED", state: "deleted" });
  }));

  it.effect("treats a Boat sandbox that errors during a stop as stopped", () => Effect.gen(function* () {
    const boat = boatWith(["ready", "error"]);
    yield* settle(stopSdkSandbox("boat", boat.box));
    expect(boat.calls).toEqual(["GET", "POST /stop", "GET"]);
  }));
});

describe("SdkSandboxes", () => {
  it.effect("reads Freestyle's state without waking a paused VM", () => Effect.gen(function* () {
    const freestyleVmState = vi.fn((_vmId: string) => Effect.succeed({ id: "vm-1", state: "paused" }));
    const connect = vi.fn();
    const status = yield* SdkSandboxes.use((sdk) => sdk.status({ provider: "freestyle", sandboxId: "vm-1" })).pipe(
      Effect.provide(SdkSandboxes.layerNoDeps.pipe(Layer.provide(Layer.succeed(SdkProviders, SdkProviders.of({
        make: () => ({ connect }) as unknown as Provider,
        freestyleVmState,
      }))))),
    );

    assert.deepStrictEqual(status, { status: "stopped", rawState: "paused" });
    expect(freestyleVmState).toHaveBeenCalledWith("vm-1");
    expect(connect).not.toHaveBeenCalled();
  }));

  it.effect("creates, inspects, and deletes Sandbox SDK sandboxes on the memory provider", () => Effect.gen(function* () {
    const sdk = yield* SdkSandboxes;
    const created = yield* sdk.create({ provider: "instabox", name: "autopr-project", labels: { project: "p1" } });
    const target = { provider: "instabox" as const, sandboxId: created.id };

    assert.strictEqual(created.name, "autopr-project");
    assert.strictEqual(created.labels.project, "p1");
    assert.isUndefined(created.desktop);
    const box = yield* created.attach;
    assert.strictEqual(box.id, created.id);

    yield* created.nativeShell.writeFile("/tmp/auth/credential", "token");
    assert.strictEqual(yield* Effect.promise(() => box.files.read("/tmp/auth/credential")), "token");
    yield* created.nativeShell.removeDirectory("/tmp/auth");
    assert.isFalse(yield* Effect.promise(() => box.files.exists("/tmp/auth")));
    const run = vi.spyOn(box, "run").mockResolvedValue({
      exitCode: null,
      stdout: "partial",
      stderr: "",
      output: "partial",
      timedOut: true,
    } as never);
    const result = yield* created.nativeShell.exec("pnpm build", { cwd: "/workspace", env: { CI: "1" }, timeoutSeconds: 30 });
    assert.deepStrictEqual(result, { exitCode: 124, stdout: "partial", stderr: "", output: "partial" });
    expect(run).toHaveBeenCalledWith("pnpm build", { cwd: "/workspace", env: { CI: "1" }, timeoutMs: 30_000 });
    assert.strictEqual((yield* sdk.inspect(target)).labels.project, "p1");
    assert.strictEqual((yield* sdk.inspect(target)).id, created.id);
    assert.deepStrictEqual(yield* sdk.status(target), { status: "started", rawState: "running" });
    yield* sdk.delete(target);
    assert.deepStrictEqual(yield* sdk.status(target), { status: "unknown", rawState: "deleted" });
    yield* sdk.delete(target);
  }).pipe(Effect.provide(SdkSandboxes.layerNoDeps.pipe(Layer.provide(Layer.succeed(SdkProviders, SdkProviders.of({
    make: (() => {
      const shared = memory();
      return () => shared;
    })(),
    freestyleVmState: () => Effect.succeed({}),
  })))))));

  it.effect("asks the provider for a sandbox's state once when starting it", () => {
    const shared = memory();
    const connect = vi.spyOn(shared, "connect");
    return Effect.gen(function* () {
      const sdk = yield* SdkSandboxes;
      const created = yield* sdk.create({ provider: "instabox" });
      connect.mockClear();

      const started = yield* sdk.start({ provider: "instabox", sandboxId: created.id });

      assert.strictEqual(started.id, created.id);
      expect(connect).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(SdkSandboxes.layerNoDeps.pipe(Layer.provide(Layer.succeed(SdkProviders, SdkProviders.of({
      make: () => shared,
      freestyleVmState: () => Effect.succeed({}),
    }))))));
  });

  it.effect("asks Instabox for its five-minute minimum idle window and everyone else for two minutes", () => {
    const shared = memory();
    const create = vi.spyOn(shared, "create");
    return Effect.gen(function* () {
      const sdk = yield* SdkSandboxes;
      yield* sdk.create({ provider: "instabox" });
      yield* sdk.create({ provider: "freestyle" });

      expect(create.mock.calls.map(([options]) => options.idleTimeoutMs)).toEqual([300_000, 120_000]);
    }).pipe(Effect.provide(SdkSandboxes.layerNoDeps.pipe(Layer.provide(Layer.succeed(SdkProviders, SdkProviders.of({
      make: () => shared,
      freestyleVmState: () => Effect.succeed({}),
    }))))));
  });
});

describe("SDK provider snapshots", () => {
  it.effect("snapshots only providers whose snapshots Autopr can also delete", () => Effect.gen(function* () {
    const sdk = yield* SdkSandboxes;
    const capable = yield* Effect.all({
      boat: sdk.snapshotCapable("boat"),
      freestyle: sdk.snapshotCapable("freestyle"),
      instabox: sdk.snapshotCapable("instabox"),
    });
    assert.deepStrictEqual(capable, { boat: false, freestyle: false, instabox: true });
  }).pipe(Effect.provide(SdkSandboxes.layer)));
});
