import { assert, describe, expect, it } from "@effect/vitest";
import type { Daytona } from "@daytona/sdk";
import { Effect, Exit, Fiber, Layer, Option } from "effect";
import { TestClock } from "effect/testing";
import { vi } from "vite-plus/test";

import { advance, fakeDriver, fakeHandle, flush, testConfig } from "../test/sandboxes";
import { DaytonaClient, DaytonaSandboxes } from "./daytona";
import { E2BSandboxes } from "./e2b";
import { SandboxError } from "./errors";
import type { SandboxHandle, SdkSandboxHandle } from "./handle";
import { Sandboxes } from "./sandboxes";
import { SdkSandboxes } from "./sdk-runtime";

function daytonaSandbox(id: string, fields: { state: string; domainAllowList?: string }) {
  const sandbox = {
    id,
    autoStopInterval: 2,
    autoArchiveInterval: 120,
    computerUse: { recording: {} },
    ...fields,
    start: vi.fn(async () => {
      sandbox.state = "started";
    }),
    stop: vi.fn(),
    setAutostopInterval: vi.fn(),
    setAutoArchiveInterval: vi.fn(),
    setAutoDeleteInterval: vi.fn(),
    updateNetworkSettings: vi.fn(async ({ domainAllowList }: { domainAllowList: string }) => {
      sandbox.domainAllowList = domainAllowList;
    }),
  };
  return sandbox;
}

const client = { get: vi.fn(), delete: vi.fn(), create: vi.fn(), snapshot: { get: vi.fn() } };

function testLayer(env: Record<string, string> = {}) {
  const daytona = Layer.effect(DaytonaSandboxes, Effect.gen(function* () {
    const driver = yield* DaytonaSandboxes;
    const fakeAttach = (handle: SandboxHandle): SandboxHandle =>
      ({ ...handle, attach: Effect.succeed({ id: handle.id } as SdkSandboxHandle) });
    return DaytonaSandboxes.of({
      ...driver,
      create: (options) => Effect.map(driver.create(options), fakeAttach),
      start: (target) => Effect.map(driver.start(target), fakeAttach),
    });
  })).pipe(
    Layer.provide(DaytonaSandboxes.layerNoDeps),
    Layer.provide(Layer.succeed(DaytonaClient, Effect.succeed(client as unknown as Daytona))),
    Layer.provide(testConfig(env)),
  );
  return Sandboxes.layerNoDeps.pipe(Layer.provideMerge(Layer.mergeAll(
    daytona,
    Layer.succeed(E2BSandboxes, E2BSandboxes.of({ ...fakeDriver(), info: () => Effect.succeedNone })),
    Layer.succeed(SdkSandboxes, SdkSandboxes.of(fakeDriver())),
  )));
}

const session = (sandboxId: string, cacheKey: string) =>
  ({ provider: "daytona" as const, cacheKey, sandboxId, workDir: "/home/widget" });

describe("Sandboxes on Daytona", () => {
  it.effect("shares one Daytona lookup across concurrent and cached reads", () => Effect.gen(function* () {
    vi.resetAllMocks();
    const sandbox = daytonaSandbox("sandbox-1", { state: "started" });
    client.get.mockResolvedValue(sandbox);
    const sandboxes = yield* Sandboxes;

    yield* Effect.all([
      sandboxes.connect({ provider: "daytona", sandboxId: sandbox.id }),
      sandboxes.connect({ provider: "daytona", sandboxId: sandbox.id }),
    ], { concurrency: "unbounded" });
    yield* sandboxes.session(session(sandbox.id, "project:thread:1"));
    yield* sandboxes.session(session(sandbox.id, "project:thread:1"));

    expect(client.get).toHaveBeenCalledTimes(1);
    expect(sandbox.updateNetworkSettings).not.toHaveBeenCalled();
  }).pipe(Effect.provide(testLayer())));

  it.effect("revalidates and restarts a cached session after its short TTL", () => Effect.gen(function* () {
    vi.resetAllMocks();
    const sandbox = daytonaSandbox("sandbox-2", { state: "started", domainAllowList: "" });
    client.get.mockImplementation(async () => sandbox);
    const sandboxes = yield* Sandboxes;

    yield* sandboxes.session(session(sandbox.id, "project:thread:2"));
    sandbox.state = "stopped";
    yield* TestClock.adjust(5_001);
    yield* sandboxes.session(session(sandbox.id, "project:thread:2"));

    expect(client.get).toHaveBeenCalledTimes(2);
    expect(sandbox.start).toHaveBeenCalledTimes(1);
  }).pipe(Effect.provide(testLayer())));

  it.effect("starts a stopped sandbox under its old restricted policy before clearing it", () => Effect.gen(function* () {
    vi.resetAllMocks();
    const sandbox = daytonaSandbox("sandbox-restricted", { state: "stopped", domainAllowList: "github.com,registry.npmjs.org" });
    client.get.mockResolvedValue(sandbox);

    const connection = yield* Sandboxes.use((sandboxes) => sandboxes.connect({ provider: "daytona", sandboxId: sandbox.id }));

    assert.strictEqual(connection.sandbox.id, sandbox.id);
    expect(sandbox.start).toHaveBeenCalledTimes(1);
    expect(sandbox.updateNetworkSettings).toHaveBeenCalledWith({ domainAllowList: "" });
  }).pipe(Effect.provide(testLayer())));

  it.effect("moves a sandbox created with the old idle window onto the two-minute auto-stop before starting it", () => Effect.gen(function* () {
    vi.resetAllMocks();
    const sandbox = { ...daytonaSandbox("sandbox-old-idle", { state: "stopped", domainAllowList: "" }), autoStopInterval: 15 };
    client.get.mockResolvedValue(sandbox);

    yield* Sandboxes.use((sandboxes) => sandboxes.start({ provider: "daytona", sandboxId: sandbox.id }));

    expect(sandbox.setAutostopInterval).toHaveBeenCalledExactlyOnceWith(2);
    expect(sandbox.setAutoArchiveInterval).not.toHaveBeenCalled();
    expect(sandbox.setAutostopInterval.mock.invocationCallOrder[0]).toBeLessThan(sandbox.start.mock.invocationCallOrder[0]!);
  }).pipe(Effect.provide(testLayer())));

  it.effect("boots a thread machine from a setup snapshot with the base machine's environment and a 14-day auto-delete", () => Effect.gen(function* () {
    vi.resetAllMocks();
    const created = daytonaSandbox("thread-machine", { state: "started" });
    client.get.mockResolvedValue({ id: "base", env: { API_KEY: "secret" } });
    client.create.mockResolvedValue(created);

    const handle = yield* Sandboxes.use((sandboxes) => sandboxes.create({
      provider: "daytona", snapshot: "autopr-setup-p1-1", autoDeleteMinutes: 20_160, inheritEnvFrom: "base",
    }));

    assert.strictEqual(handle.id, "thread-machine");
    expect(client.get).toHaveBeenCalledWith("base");
    expect(client.create).toHaveBeenCalledWith(expect.objectContaining({
      snapshot: "autopr-setup-p1-1", autoDeleteInterval: 20_160, autoStopInterval: 2, envVars: { API_KEY: "secret" },
    }));
  }).pipe(Effect.provide(testLayer())));

  it.effect("snapshots any provider through its Sandbox SDK capability, and reports none without one", () => Effect.gen(function* () {
    const snapshot = vi.fn(async () => ({ id: "sn_setup" }));
    const sdk = (capabilities: string[]) => ({ capabilities: new Set(capabilities), snapshot }) as unknown as SdkSandboxHandle;
    const machines: Record<string, SdkSandboxHandle> = { instabox: sdk(["pause", "snapshot"]), boat: sdk([]) };
    const layer = Sandboxes.layerNoDeps.pipe(Layer.provide(Layer.mergeAll(
      Layer.succeed(DaytonaSandboxes, DaytonaSandboxes.of({ ...fakeDriver(), startNative: () => Effect.die("unused") })),
      Layer.succeed(E2BSandboxes, E2BSandboxes.of({ ...fakeDriver(), info: () => Effect.succeedNone })),
      Layer.succeed(SdkSandboxes, SdkSandboxes.of(fakeDriver({
        snapshotCapable: () => Effect.succeed(true),
        start: ({ provider, sandboxId }) => Effect.succeed(fakeHandle({ provider, id: sandboxId, attach: Effect.succeed(machines[provider]!) })),
      }))),
    )));

    const [instabox, boat] = yield* Sandboxes.use((sandboxes) => Effect.all([
      sandboxes.snapshot({ provider: "instabox", sandboxId: "base-1" }),
      sandboxes.snapshot({ provider: "boat", sandboxId: "base-2" }),
    ])).pipe(Effect.provide(layer));

    assert.strictEqual(instabox, "sn_setup");
    assert.strictEqual(boat, undefined);
    expect(snapshot).toHaveBeenCalledTimes(1);
  }));

  it.effect("stops a Daytona container before its cold snapshot, which Daytona only takes from a stopped sandbox", () => Effect.gen(function* () {
    const steps: string[] = [];
    const sdk = {
      capabilities: new Set(["snapshot"]),
      snapshot: vi.fn(async () => {
        steps.push("snapshot");
        return { id: "sdk-setup" };
      }),
    } as unknown as SdkSandboxHandle;
    const layer = Sandboxes.layerNoDeps.pipe(Layer.provide(Layer.mergeAll(
      Layer.succeed(DaytonaSandboxes, DaytonaSandboxes.of({
        ...fakeDriver({
          snapshotCapable: () => Effect.succeed(true),
          start: ({ sandboxId }) => Effect.succeed(fakeHandle({ id: sandboxId, attach: Effect.succeed(sdk) })),
          beforeSnapshot: () => Effect.sync(() => {
            steps.push("stop");
          }),
        }),
        startNative: () => Effect.die("unused"),
      })),
      Layer.succeed(E2BSandboxes, E2BSandboxes.of({ ...fakeDriver(), info: () => Effect.succeedNone })),
      Layer.succeed(SdkSandboxes, SdkSandboxes.of(fakeDriver())),
    )));

    const id = yield* Sandboxes.use((sandboxes) => sandboxes.snapshot({ provider: "daytona", sandboxId: "builder" })).pipe(Effect.provide(layer));

    assert.strictEqual(id, "sdk-setup");
    assert.deepStrictEqual(steps, ["stop", "snapshot"]);
  }));

  it.effect("hands out the started sandbox's own SDK object from the same start", () => Effect.gen(function* () {
    vi.resetAllMocks();
    const sandbox = daytonaSandbox("sandbox-native", { state: "stopped", domainAllowList: "" });
    client.get.mockResolvedValue(sandbox);
    const daytona = yield* DaytonaSandboxes;

    const handle = yield* daytona.start({ provider: "daytona", sandboxId: sandbox.id });
    assert.strictEqual(yield* daytona.startNative({ provider: "daytona", sandboxId: sandbox.id }), sandbox as never);

    assert.strictEqual(handle.id, sandbox.id);
    expect(client.get).toHaveBeenCalledTimes(1);
    expect(sandbox.start).toHaveBeenCalledTimes(1);
  }).pipe(Effect.provide(testLayer())));

  it.effect("forks only VM sandboxes, into a machine that deletes itself once it stops", () => Effect.gen(function* () {
    vi.resetAllMocks();
    const forked = daytonaSandbox("sandbox-fork", { state: "started", domainAllowList: "" });
    const sandbox = {
      ...daytonaSandbox("sandbox-parent", { state: "started", domainAllowList: "" }),
      snapshot: "autopr-vm",
      fork: vi.fn(async (_params: { name: string }) => forked),
    };
    client.get.mockResolvedValue(sandbox);
    client.snapshot.get.mockResolvedValue({ sandboxClass: "linux-vm" });
    const sandboxes = yield* Sandboxes;

    const handle = yield* sandboxes.fork({ provider: "daytona", sandboxId: sandbox.id });

    assert.strictEqual(handle.pipe(Option.map(({ id }) => id), Option.getOrUndefined), "sandbox-fork");
    expect(client.snapshot.get).toHaveBeenCalledWith("autopr-vm");
    expect(sandbox.fork.mock.calls[0]![0].name).toMatch(/^autopr-fork-/);
    expect(forked.setAutoDeleteInterval).toHaveBeenCalledWith(0);

    client.snapshot.get.mockResolvedValue({ sandboxClass: "container" });
    assert.isTrue(Option.isNone(yield* sandboxes.fork({ provider: "daytona", sandboxId: sandbox.id })));
    expect(sandbox.fork).toHaveBeenCalledTimes(1);
    assert.isTrue(Option.isNone(yield* sandboxes.fork({ provider: "boat", sandboxId: "boat-1" })));
  }).pipe(Effect.provide(testLayer())));

  it.effect("deletes a fork by name when it does not come up", () => Effect.gen(function* () {
    vi.resetAllMocks();
    const orphan = daytonaSandbox("sandbox-orphan", { state: "starting" });
    const sandbox = {
      ...daytonaSandbox("sandbox-parent-2", { state: "started", domainAllowList: "" }),
      snapshot: "autopr-vm",
      fork: vi.fn(async () => {
        throw new Error("Sandbox failed to start within the timeout");
      }),
    };
    client.get.mockImplementation(async (id: string) => id.startsWith("autopr-fork-") ? orphan : sandbox);
    client.snapshot.get.mockResolvedValue({ sandboxClass: "linux-vm" });

    yield* Effect.flip(Sandboxes.use((sandboxes) => sandboxes.fork({ provider: "daytona", sandboxId: sandbox.id })));

    expect(client.delete).toHaveBeenCalledWith(orphan, expect.any(Number), true);
  }).pipe(Effect.provide(testLayer())));

  it.effect("reads Daytona's stdout from result, or from artifacts when result is empty", () => Effect.gen(function* () {
    vi.resetAllMocks();
    const executeCommand = vi.fn()
      .mockResolvedValueOnce({ exitCode: 0, result: "main\n", artifacts: { stdout: "main\n" } })
      .mockResolvedValueOnce({ exitCode: 0, result: "", artifacts: { stdout: "abc123\n" } });
    const sandbox = { ...daytonaSandbox("sandbox-git", { state: "started", domainAllowList: "" }), process: { executeCommand } };
    client.get.mockResolvedValue(sandbox);

    const { nativeShell } = yield* Sandboxes.use((sandboxes) => sandboxes.inspect({ provider: "daytona", sandboxId: sandbox.id }));

    assert.strictEqual((yield* nativeShell.exec("git branch --show-current", { cwd: "/repo" })).stdout, "main\n");
    assert.strictEqual((yield* nativeShell.exec("git rev-parse HEAD")).stdout, "abc123\n");
    expect(executeCommand).toHaveBeenCalledWith("git branch --show-current", "/repo", undefined, undefined);
  }).pipe(Effect.provide(testLayer())));

  it.effect("refuses to start a stopped sandbox before applying a configured restriction", () => Effect.gen(function* () {
    vi.resetAllMocks();
    const sandbox = daytonaSandbox("sandbox-unsecured", { state: "stopped" });
    client.get.mockResolvedValue(sandbox);

    const error = yield* Effect.flip(Sandboxes.use((sandboxes) => sandboxes.start({ provider: "daytona", sandboxId: sandbox.id })));

    assert.instanceOf(error, SandboxError);
    assert.strictEqual(error.reason._tag, "SandboxRefused");
    expect(error.message).toContain("Refusing to start a sandbox");
    expect(sandbox.start).not.toHaveBeenCalled();
    expect(sandbox.updateNetworkSettings).not.toHaveBeenCalled();
  }).pipe(Effect.provide(testLayer({ DAYTONA_DOMAIN_ALLOW_LIST: "github.com" }))));

  it.effect("waits through a Daytona state transition before starting", () => Effect.gen(function* () {
    vi.resetAllMocks();
    const sandbox = daytonaSandbox("sandbox-stopping", { state: "stopping", domainAllowList: "" });
    sandbox.start.mockImplementation(async () => {
      if (sandbox.state === "stopping") throw new Error("Sandbox state change in progress");
      sandbox.state = "started";
    });
    client.get.mockResolvedValue(sandbox);

    const started = yield* Effect.forkChild(Sandboxes.use((sandboxes) =>
      sandboxes.start({ provider: "daytona", sandboxId: sandbox.id })));
    yield* flush;
    sandbox.state = "stopped";
    yield* advance(1_000);

    assert.strictEqual((yield* Fiber.join(started)).id, sandbox.id);
    expect(sandbox.start).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(testLayer())));

  it.effect("waits through a Daytona state transition before deleting", () => Effect.gen(function* () {
    vi.resetAllMocks();
    const sandbox = { id: "sandbox-deleting" };
    client.get.mockResolvedValue(sandbox);
    client.delete
      .mockRejectedValueOnce(new Error("Sandbox state change in progress"))
      .mockResolvedValueOnce(undefined);

    const deletion = yield* Effect.forkChild(Sandboxes.use((sandboxes) =>
      sandboxes.delete({ provider: "daytona", sandboxId: sandbox.id })));
    yield* advance(2_000);
    yield* Fiber.join(deletion);

    expect(client.get).toHaveBeenCalledTimes(2);
    expect(client.delete).toHaveBeenCalledTimes(2);
    expect(client.delete.mock.calls[0]).toEqual([sandbox, 120, true]);
  }).pipe(Effect.provide(testLayer())));

  it.effect("backs off Daytona rate limits until the next delay would pass the deadline", () => Effect.gen(function* () {
    vi.resetAllMocks();
    const sandbox = { id: "sandbox-throttled" };
    const rateLimitError = Object.assign(new Error("Too many requests"), { status: 429 });
    client.get.mockResolvedValue(sandbox);
    client.delete.mockRejectedValue(rateLimitError);

    const deletion = yield* Effect.forkChild(Sandboxes.use((sandboxes) =>
      sandboxes.delete({ provider: "daytona", sandboxId: sandbox.id })));
    yield* advance(14_000);
    expect(client.delete).toHaveBeenCalledTimes(4);
    yield* advance(1_000);
    expect(client.delete).toHaveBeenCalledTimes(5);
    yield* advance(120_000);

    const exit = yield* Fiber.await(deletion);
    assert.isTrue(Exit.isFailure(exit));
    const error = yield* Effect.flip(Fiber.join(deletion));
    assert.strictEqual(error.reason._tag, "SandboxRateLimited");
    assert.strictEqual("cause" in error.reason ? error.reason.cause : undefined, rateLimitError);
    expect(client.delete).toHaveBeenCalledTimes(15);
  }).pipe(Effect.provide(testLayer())));

  it.effect("retries a rate-limited Daytona deletion", () => Effect.gen(function* () {
    vi.resetAllMocks();
    const sandbox = { id: "sandbox-rate-limited" };
    client.get.mockResolvedValue(sandbox);
    client.delete
      .mockRejectedValueOnce(Object.assign(new Error("Too many requests"), { name: "DaytonaRateLimitError" }))
      .mockResolvedValueOnce(undefined);

    const deletion = yield* Effect.forkChild(Sandboxes.use((sandboxes) =>
      sandboxes.delete({ provider: "daytona", sandboxId: sandbox.id })));
    yield* advance(1_000);
    yield* Fiber.join(deletion);

    expect(client.get).toHaveBeenCalledTimes(2);
    expect(client.delete).toHaveBeenCalledTimes(2);
  }).pipe(Effect.provide(testLayer())));

  it.effect("treats a sandbox Daytona no longer has as deleted", () => Effect.gen(function* () {
    vi.resetAllMocks();
    client.get.mockRejectedValue(new Error("Sandbox not found"));

    yield* Sandboxes.use((sandboxes) => sandboxes.delete({ provider: "daytona", sandboxId: "gone" }));

    expect(client.delete).not.toHaveBeenCalled();
  }).pipe(Effect.provide(testLayer())));

  it.effect("reports a stopped sandbox as not started without starting it", () => Effect.gen(function* () {
    vi.resetAllMocks();
    const sandbox = daytonaSandbox("sandbox-stopped", { state: "stopped", domainAllowList: "" });
    client.get.mockResolvedValue(sandbox);

    const error = yield* Effect.flip(Sandboxes.use((sandboxes) => sandboxes.inspect({ provider: "daytona", sandboxId: sandbox.id })));

    assert.strictEqual(error.reason._tag, "SandboxRuntimeNotStartedError");
    expect(error.reason).toMatchObject({ code: "SANDBOX_RUNTIME_NOT_STARTED", state: "stopped" });
    expect(sandbox.start).not.toHaveBeenCalled();
  }).pipe(Effect.provide(testLayer())));

  it.effect("reports a stopped sandbox as not started before checking its network policy", () => Effect.gen(function* () {
    vi.resetAllMocks();
    const sandbox = daytonaSandbox("sandbox-stopped-policy", { state: "stopped", domainAllowList: "" });
    client.get.mockResolvedValue(sandbox);

    const error = yield* Effect.flip(Sandboxes.use((sandboxes) => sandboxes.inspect({ provider: "daytona", sandboxId: sandbox.id })));

    assert.strictEqual(error.reason._tag, "SandboxRuntimeNotStartedError");
    expect(sandbox.updateNetworkSettings).not.toHaveBeenCalled();
  }).pipe(Effect.provide(testLayer({ DAYTONA_DOMAIN_ALLOW_LIST: "github.com" }))));

  it.effect("starts a sandbox again for a session after a stop or delete", () => Effect.gen(function* () {
    vi.resetAllMocks();
    const sandbox = daytonaSandbox("sandbox-session-restart", { state: "started", domainAllowList: "" });
    sandbox.stop.mockImplementation(async () => {
      sandbox.state = "stopped";
    });
    client.get.mockResolvedValue(sandbox);
    const sandboxes = yield* Sandboxes;
    const target = { provider: "daytona" as const, sandboxId: sandbox.id };

    yield* sandboxes.session(session(sandbox.id, "project:thread:restart"));
    yield* sandboxes.stop(target);
    yield* sandboxes.session(session(sandbox.id, "project:thread:restart"));
    expect(sandbox.start).toHaveBeenCalledOnce();

    const reads = client.get.mock.calls.length;
    yield* sandboxes.delete(target);
    yield* sandboxes.session(session(sandbox.id, "project:thread:restart"));
    expect(client.get.mock.calls.length).toBe(reads + 2);
  }).pipe(Effect.provide(testLayer())));

  it.effect("gives each session of one sandbox its own work directory", () => Effect.gen(function* () {
    vi.resetAllMocks();
    const sandbox = daytonaSandbox("sandbox-workdirs", { state: "started", domainAllowList: "" });
    client.get.mockResolvedValue(sandbox);
    const sandboxes = yield* Sandboxes;

    const [first, second] = yield* Effect.all([
      sandboxes.session({ provider: "daytona", sandboxId: sandbox.id, workDir: "/home/widget" }),
      sandboxes.session({ provider: "daytona", sandboxId: sandbox.id, workDir: "/home/gadget" }),
    ], { concurrency: "unbounded" });

    assert.strictEqual(first.workDir, "/home/widget");
    assert.strictEqual(second.workDir, "/home/gadget");
    expect(client.get).toHaveBeenCalledOnce();
  }).pipe(Effect.provide(testLayer())));

  it.effect("starts a sandbox again after a stop instead of reusing its attachment", () => Effect.gen(function* () {
    vi.resetAllMocks();
    const sandbox = daytonaSandbox("sandbox-restart", { state: "started", domainAllowList: "" });
    sandbox.stop.mockImplementation(async () => {
      sandbox.state = "stopped";
    });
    client.get.mockResolvedValue(sandbox);
    const sandboxes = yield* Sandboxes;
    const target = { provider: "daytona" as const, sandboxId: sandbox.id };

    yield* sandboxes.connect(target);
    yield* sandboxes.stop(target);
    yield* sandboxes.connect(target);

    expect(sandbox.start).toHaveBeenCalledOnce();
    assert.strictEqual(sandbox.state, "started");
  }).pipe(Effect.provide(testLayer())));

  it.effect("classifies a provider's timeout, keeping it as the reason's cause", () => Effect.gen(function* () {
    vi.resetAllMocks();
    const timeout = Object.assign(new Error("Sandbox start timed out"), { name: "DaytonaTimeoutError" });
    client.get.mockRejectedValue(timeout);
    const error = yield* Effect.flip(Sandboxes.use((sandboxes) => sandboxes.status({ provider: "daytona", sandboxId: "slow" })));
    assert.strictEqual(error.reason._tag, "SandboxTimeout");
    assert.strictEqual("cause" in error.reason ? error.reason.cause : undefined, timeout);
  }).pipe(Effect.provide(testLayer())));
});
