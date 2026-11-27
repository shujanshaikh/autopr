import { assert, describe, expect, it } from "@effect/vitest";
import { createSandbox, SandboxError as SdkError, type Capability, type Sandbox } from "@opencoredev/sandbox-sdk";
import { memory } from "@opencoredev/sandbox-sdk/memory";
import type { Provider } from "@opencoredev/sandbox-sdk/provider";
import { Effect, Fiber, Layer } from "effect";
import { afterEach, vi } from "vite-plus/test";

import { advance } from "../test/sandboxes";
import { SdkProviders, SdkSandboxes, SdkSandboxRuntime, startSdkRuntime, stopSdkRuntime } from "./sdk-runtime";

/** A Boat sandbox whose API reports `states` in order, one per GET, alongside `fields`. */
function boatWith(states: string[], status: "running" | "stopped" = "running", fields: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const request = vi.fn(async (method: string, path: string) => {
    calls.push(`${method} ${path.replace("/sandboxes/{sandboxId}", "")}`.trim());
    if (method !== "GET") return {};
    return { sandbox: { ...fields, state: states.shift() ?? "ready" } };
  });
  const box = { id: "boat-1", labels: {}, native: { request } } as unknown as Sandbox<unknown, Capability>;
  return { runtime: new SdkSandboxRuntime("boat", box, status), calls, states };
}

/** Runs `effect` to completion while the test clock moves 20 seconds. */
const settle = <A, E>(effect: Effect.Effect<A, E>) => Effect.gen(function* () {
  const fiber = yield* Effect.forkChild(effect);
  yield* advance(20_000);
  return yield* Fiber.join(fiber);
});

describe("SdkSandboxRuntime", () => {
  let runtime: SdkSandboxRuntime | undefined;

  afterEach(async () => {
    await runtime?.box.destroy();
    runtime = undefined;
  });

  async function create() {
    const box = await createSandbox(memory(), { labels: { "autopr-project-id": "project" } });
    runtime = new SdkSandboxRuntime("boat", box, "running", "autopr-project");
    return runtime;
  }

  it("keeps its name and labels and reports a running sandbox as started", async () => {
    const sandbox = await create();
    expect(sandbox.name).toBe("autopr-project");
    expect(sandbox.labels["autopr-project-id"]).toBe("project");
    expect(sandbox.state).toBe("started");
    expect(sandbox.autoStopInterval).toBe(60);
  });

  it("runs commands with Daytona-shaped results", async () => {
    const sandbox = await create();
    await expect(sandbox.process.executeCommand("printf hello", "/workspace")).resolves.toMatchObject({
      exitCode: 0,
      stdout: "hello",
      result: "hello",
    });
    await expect(sandbox.process.executeCommand("false")).resolves.toMatchObject({ exitCode: 1 });
    await expect(sandbox.process.executeSessionCommand("s1", { command: "printf ok" }, 30)).resolves.toMatchObject({
      cmdId: "s1",
      exitCode: 0,
      output: "ok",
    });
  });

  it("writes and removes files", async () => {
    const sandbox = await create();
    await sandbox.fs.uploadFile(new TextEncoder().encode("token"), "/tmp/auth/credential");
    expect(await sandbox.box.files.read("/tmp/auth/credential")).toBe("token");
    await sandbox.fs.deleteFile("/tmp/auth", true);
    expect(await sandbox.box.files.exists("/tmp/auth")).toBe(false);
  });
});

describe("Boat lifecycle", () => {
  it.effect("stops and resumes Boat through its API, waiting for each to finish", () => Effect.gen(function* () {
    const boat = boatWith(["ready", "archiving", "archived"]);
    yield* settle(stopSdkRuntime(boat.runtime));
    expect(boat.calls).toEqual(["GET", "POST /stop", "GET", "GET"]);
    expect(boat.runtime.state).toBe("stopped");

    // Boat refuses a resume before the stop finishes, and resumes take a while.
    boat.calls.length = 0;
    boat.states.push("archiving", "archived", "provisioning", "ready");
    yield* settle(startSdkRuntime(boat.runtime));
    expect(boat.calls).toEqual(["GET", "GET", "POST /resume", "GET", "GET"]);
    expect(boat.runtime.state).toBe("started");
  }));

  it.effect("stops a running Boat sandbox that reports null stop fields", () => Effect.gen(function* () {
    const boat = boatWith(["ready", "archived"], "running", { stop: null, status: null });
    yield* settle(stopSdkRuntime(boat.runtime));
    expect(boat.calls).toEqual(["GET", "POST /stop", "GET"]);
    expect(boat.runtime.state).toBe("stopped");

    const saving = boatWith(["ready", "archiving", "archiving"], "running", { stop: { status: null } });
    saving.states.push("archived");
    yield* settle(stopSdkRuntime(saving.runtime));
    expect(saving.calls).toEqual(["GET", "POST /stop", "GET", "GET", "GET"]);
  }));

  it.effect("does not resume a Boat sandbox that is already running or starting", () => Effect.gen(function* () {
    const running = boatWith(["ready"], "stopped");
    yield* settle(startSdkRuntime(running.runtime));
    expect(running.calls).toEqual(["GET"]);

    const starting = boatWith(["init", "provisioning", "ready"], "stopped");
    yield* settle(startSdkRuntime(starting.runtime));
    expect(starting.calls).not.toContain("POST /resume");
    expect(starting.runtime.state).toBe("started");
  }));

  it.effect("waits out a Boat stop already in progress without stopping again", () => Effect.gen(function* () {
    const boat = boatWith(["archiving", "archiving", "archived"], "stopped");
    yield* settle(stopSdkRuntime(boat.runtime));
    expect(boat.calls).toEqual(["GET", "GET", "GET"]);

    const stopped = boatWith(["archived"], "stopped");
    yield* settle(stopSdkRuntime(stopped.runtime));
    expect(stopped.calls).toEqual(["GET"]);
  }));

  it.effect("fails with a typed timeout when Boat never finishes a stop", () => Effect.gen(function* () {
    const boat = boatWith(Array.from({ length: 200 }, () => "archiving"), "stopped");
    const stopping = yield* Effect.forkChild(stopSdkRuntime(boat.runtime));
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

    const error = yield* Effect.flip(stopSdkRuntime(new SdkSandboxRuntime("boat", box, "stopped")));

    expect(error.reason).toMatchObject({ _tag: "SandboxRuntimeNotStartedError", code: "SANDBOX_RUNTIME_NOT_STARTED", state: "deleted" });
  }));

  it.effect("treats a Boat sandbox that errors during a stop as stopped", () => Effect.gen(function* () {
    const boat = boatWith(["ready", "error"]);
    yield* settle(stopSdkRuntime(boat.runtime));
    expect(boat.calls).toEqual(["GET", "POST /stop", "GET"]);
    expect(boat.runtime.state).toBe("stopped");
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
    // Freestyle's connect reads a file inside the VM, which would wake it.
    expect(connect).not.toHaveBeenCalled();
  }));

  it.effect("creates, inspects, and deletes Sandbox SDK sandboxes on the memory provider", () => Effect.gen(function* () {
    const sdk = yield* SdkSandboxes;
    const created = yield* sdk.create({ provider: "instabox", name: "autopr-project", labels: { project: "p1" } });
    const target = { provider: "instabox" as const, sandboxId: created.id };

    assert.strictEqual(created.name, "autopr-project");
    assert.isUndefined(created.desktop);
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
});
