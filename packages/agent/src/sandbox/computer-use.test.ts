import { assert, describe, expect, it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { vi } from "vite-plus/test";

import { advance, flush } from "../test/sandboxes";
import {
  COMPUTER_USE_PROCESS_NAMES,
  ComputerUse,
  fromPromiseComputerUse,
  type ComputerUseLifecycle,
  type ComputerUseProcessName,
  type EnsureComputerUseReadyOptions,
  type RecoverComputerUseStreamOptions,
} from "./computer-use";
import { ComputerUseNotReadyError, errorMessage, SandboxError, SandboxProviderFailure } from "./errors";

function processStatuses(initial: Partial<Record<ComputerUseProcessName, boolean>> = {}) {
  return new Map<ComputerUseProcessName, boolean>(
    COMPUTER_USE_PROCESS_NAMES.map((name) => [name, initial[name] ?? true]),
  );
}

/** A port probe that finds each port down once, as when its process needs a restart. */
function downOncePerPort() {
  const probed = new Set<number>();
  return (port: number) => Effect.sync(() => {
    const up = probed.has(port);
    probed.add(port);
    return up;
  });
}

const call = <A>(operation: () => PromiseLike<A>) => Effect.tryPromise({
  try: async () => await operation(),
  catch: (cause) => new SandboxError({ provider: "daytona", reason: new SandboxProviderFailure({ message: errorMessage(cause), cause }) }),
});

/** Daytona's Promise supervisor, adapted the way the Daytona provider adapts it. */
const api = (lifecycle: ComputerUseLifecycle) => fromPromiseComputerUse(lifecycle, call);

const ensureReady = (lifecycle: ComputerUseLifecycle, options: EnsureComputerUseReadyOptions, key = "desktop") =>
  ComputerUse.use((computerUse) => computerUse.ensureReady(key, api(lifecycle), options));
const recoverStream = (lifecycle: ComputerUseLifecycle, options: RecoverComputerUseStreamOptions) =>
  ComputerUse.use((computerUse) => computerUse.recoverStream("desktop", api(lifecycle), options));

const withProcesses = (statuses: Map<ComputerUseProcessName, boolean>) =>
  vi.fn(async (name: string) => ({ processName: name, running: statuses.get(name as ComputerUseProcessName) }));

describe("fromPromiseComputerUse", () => {
  it.effect("reads each process status field on its own", () => Effect.gen(function* () {
    const processStatus = api({
      getStatus: async () => "active",
      start: async () => undefined,
      getProcessStatus: async () => ({ running: true, status: null }),
    }).processStatus!;

    assert.deepStrictEqual(yield* processStatus("xvfb"), { running: true });
  }));
});

describe("computer-use readiness", () => {
  it.effect("accepts partial aggregate status when every core desktop process is running", () => Effect.gen(function* () {
    const computerUse = {
      getStatus: vi.fn(async () => ({ status: "partial" })),
      getProcessStatus: withProcesses(processStatuses()),
      restartProcess: vi.fn(async () => undefined),
      start: vi.fn(async () => undefined),
    };

    yield* ensureReady(computerUse, { cacheMs: 0, timeoutMs: 0 });

    expect(computerUse.start).not.toHaveBeenCalled();
    expect(computerUse.restartProcess).not.toHaveBeenCalled();
  }).pipe(Effect.provide(ComputerUse.layer)));

  it.effect("repairs a stopped process even when Daytona still reports the desktop as active", () => Effect.gen(function* () {
    const statuses = processStatuses({ novnc: false });
    const computerUse = {
      getStatus: vi.fn(async () => ({ status: "active" })),
      getProcessStatus: withProcesses(statuses),
      restartProcess: vi.fn(async (name: string) => {
        statuses.set(name as ComputerUseProcessName, true);
      }),
      start: vi.fn(async () => undefined),
    };

    yield* ensureReady(computerUse, { cacheMs: 0, pollIntervalMs: 0, timeoutMs: 10 });

    expect(computerUse.restartProcess).toHaveBeenCalledExactlyOnceWith("novnc");
    expect(computerUse.start).not.toHaveBeenCalled();
  }).pipe(Effect.provide(ComputerUse.layer)));

  it.effect("coalesces concurrent readiness checks for one desktop", () => Effect.gen(function* () {
    let releaseStatus: (() => void) | undefined;
    const statusGate = new Promise<void>((resolve) => {
      releaseStatus = resolve;
    });
    const computerUse = {
      getStatus: vi.fn(async () => {
        await statusGate;
        return { status: "active" };
      }),
      getProcessStatus: withProcesses(processStatuses()),
      start: vi.fn(async () => undefined),
    };

    const first = yield* Effect.forkChild(ensureReady(computerUse, { cacheMs: 0 }));
    const second = yield* Effect.forkChild(ensureReady(computerUse, { cacheMs: 0 }));
    yield* flush;
    releaseStatus?.();
    yield* Fiber.joinAll([first, second]);

    expect(computerUse.getStatus).toHaveBeenCalledOnce();
    expect(computerUse.getProcessStatus).toHaveBeenCalledTimes(4);
  }).pipe(Effect.provide(ComputerUse.layer)));

  it.effect("trusts a ready desktop across refreshed provider wrappers that share a key", () => Effect.gen(function* () {
    const first = { getStatus: vi.fn(async () => ({ status: "active" })), start: vi.fn(async () => undefined) };
    const refreshed = { getStatus: vi.fn(async () => ({ status: "active" })), start: vi.fn(async () => undefined) };

    yield* ensureReady(first, {});
    yield* ensureReady(refreshed, {});

    expect(first.getStatus).toHaveBeenCalledOnce();
    expect(refreshed.getStatus).not.toHaveBeenCalled();
  }).pipe(Effect.provide(ComputerUse.layer)));

  it.effect("inspects again once the ready window ends or the key is invalidated", () => Effect.gen(function* () {
    const computerUse = { getStatus: vi.fn(async () => ({ status: "active" })), start: vi.fn(async () => undefined) };
    const service = yield* ComputerUse;

    yield* ensureReady(computerUse, { cacheMs: 1_000 });
    yield* advance(1_000);
    yield* ensureReady(computerUse, { cacheMs: 1_000 });
    yield* service.invalidate("desktop");
    yield* ensureReady(computerUse, { cacheMs: 1_000 });

    expect(computerUse.getStatus).toHaveBeenCalledTimes(3);
  }).pipe(Effect.provide(ComputerUse.layer)));

  it.effect("restarts only the core process the provider reports as stopped", () => Effect.gen(function* () {
    const statuses = processStatuses({ x11vnc: false });
    const computerUse = {
      getStatus: vi.fn(async () => ({ status: "partial" })),
      getProcessStatus: withProcesses(statuses),
      restartProcess: vi.fn(async (name: string) => {
        statuses.set(name as ComputerUseProcessName, true);
      }),
      start: vi.fn(async () => undefined),
    };

    yield* ensureReady(computerUse, { cacheMs: 0, pollIntervalMs: 0, timeoutMs: 10 });

    expect(computerUse.restartProcess).toHaveBeenCalledExactlyOnceWith("x11vnc");
    expect(computerUse.start).not.toHaveBeenCalled();
  }).pipe(Effect.provide(ComputerUse.layer)));

  it.effect("starts an inactive desktop without stopping it first", () => Effect.gen(function* () {
    let active = false;
    const computerUse = {
      getStatus: vi.fn(async () => ({ status: active ? "active" : "inactive" })),
      start: vi.fn(async () => {
        active = true;
      }),
    };

    yield* ensureReady(computerUse, { cacheMs: 0, pollIntervalMs: 0, timeoutMs: 10 });

    expect(computerUse.start).toHaveBeenCalledOnce();
  }).pipe(Effect.provide(ComputerUse.layer)));

  it.effect("fails with process diagnostics instead of resetting the entire desktop", () => Effect.gen(function* () {
    const computerUse = {
      getStatus: vi.fn(async () => ({ status: "partial" })),
      getProcessStatus: withProcesses(processStatuses({ novnc: false })),
      getProcessErrors: vi.fn(async () => ({ errors: "still unavailable" })),
      restartProcess: vi.fn(async () => undefined),
      start: vi.fn(async () => undefined),
    };

    const error = yield* Effect.flip(ensureReady(computerUse, { cacheMs: 0, pollIntervalMs: 0, timeoutMs: 0 }));

    assert.instanceOf(error, ComputerUseNotReadyError);
    expect(error.message).toMatch(/novnc running=false.*still unavailable/);
    expect(computerUse.restartProcess).toHaveBeenCalledExactlyOnceWith("novnc");
  }).pipe(Effect.provide(ComputerUse.layer)));

  it.effect("bounds status requests that never settle", () => Effect.gen(function* () {
    const never = () => new Promise<never>(() => undefined);
    const computerUse = { getStatus: vi.fn(never), getProcessStatus: vi.fn(never), start: vi.fn(async () => undefined) };

    const readiness = yield* Effect.forkChild(ensureReady(computerUse, { cacheMs: 0, pollIntervalMs: 0, timeoutMs: 25 }));
    yield* advance(3_000, 25);

    expect((yield* Effect.flip(Fiber.join(readiness))).message).toContain("Sandbox desktop did not become ready");
  }).pipe(Effect.provide(ComputerUse.layer)));

  it.effect("bounds diagnostics after readiness times out", () => Effect.gen(function* () {
    const never = () => new Promise<never>(() => undefined);
    const computerUse = {
      getStatus: vi.fn(async () => ({ status: "partial" })),
      getProcessStatus: withProcesses(processStatuses({ novnc: false })),
      getProcessErrors: vi.fn(never),
      getProcessLogs: vi.fn(never),
      restartProcess: vi.fn(async () => undefined),
      start: vi.fn(async () => undefined),
    };

    const readiness = yield* Effect.forkChild(ensureReady(computerUse, { cacheMs: 0, pollIntervalMs: 0, timeoutMs: 0 }));
    yield* advance(3_000, 100);

    expect((yield* Effect.flip(Fiber.join(readiness))).message).toMatch(/errors_error=.*timed out.*logs_error=.*timed out/i);
  }).pipe(Effect.provide(ComputerUse.layer)));
});

describe("VNC stream recovery", () => {
  const healthy = () => ({
    getStatus: vi.fn(async () => ({ status: "active" })),
    getProcessStatus: withProcesses(processStatuses()),
    restartProcess: vi.fn(async (_name: string) => undefined),
    start: vi.fn(async () => undefined),
  });

  it.effect("reattaches the VNC transport without restarting the desktop session", () => Effect.gen(function* () {
    const computerUse = healthy();

    yield* recoverStream(computerUse, { pollIntervalMs: 0, timeoutMs: 10, probePort: downOncePerPort() });

    expect(computerUse.restartProcess.mock.calls).toEqual([["x11vnc"], ["novnc"]]);
    expect(computerUse.start).not.toHaveBeenCalled();
  }).pipe(Effect.provide(ComputerUse.layer)));

  it.effect("coalesces concurrent VNC recovery requests", () => Effect.gen(function* () {
    let releaseRestart: (() => void) | undefined;
    const restartGate = new Promise<void>((resolve) => {
      releaseRestart = resolve;
    });
    const computerUse = healthy();
    computerUse.restartProcess.mockImplementation(async (name: string) => {
      if (name === "x11vnc") await restartGate;
    });

    const probePort = downOncePerPort();
    const first = yield* Effect.forkChild(recoverStream(computerUse, { pollIntervalMs: 0, probePort }));
    const second = yield* Effect.forkChild(recoverStream(computerUse, { pollIntervalMs: 0, probePort }));
    yield* flush;
    releaseRestart?.();
    yield* Fiber.joinAll([first, second]);

    expect(computerUse.restartProcess.mock.calls).toEqual([["x11vnc"], ["novnc"]]);
  }).pipe(Effect.provide(ComputerUse.layer)));

  it.effect("keeps a reachable x11vnc session alive while replacing noVNC", () => Effect.gen(function* () {
    const computerUse = healthy();

    yield* recoverStream(computerUse, { pollIntervalMs: 0, timeoutMs: 10, probePort: () => Effect.succeed(true) });

    expect(computerUse.restartProcess).toHaveBeenCalledExactlyOnceWith("novnc");
  }).pipe(Effect.provide(ComputerUse.layer)));

  it.effect("waits for x11vnc before restarting noVNC and returning the stream", () => Effect.gen(function* () {
    const events: string[] = [];
    const probes = new Map([[5901, 0], [6080, 0]]);
    const computerUse = healthy();
    computerUse.restartProcess.mockImplementation(async (name: string) => {
      events.push(`restart:${name}`);
    });

    yield* recoverStream(computerUse, {
      pollIntervalMs: 0,
      timeoutMs: 20,
      probePort: (port) => Effect.sync(() => {
        events.push(`probe:${port}`);
        const attempts = probes.get(port) ?? 0;
        probes.set(port, attempts + 1);
        return attempts > 0;
      }),
    });

    expect(events).toEqual(["probe:5901", "restart:x11vnc", "probe:5901", "restart:novnc", "probe:6080", "probe:6080"]);
  }).pipe(Effect.provide(ComputerUse.layer)));

  it.effect("does not restart noVNC when x11vnc never binds its socket", () => Effect.gen(function* () {
    const computerUse = { ...healthy(), getProcessErrors: vi.fn(async () => ({ errors: "caught signal: 11" })) };

    const error = yield* Effect.flip(recoverStream(computerUse, {
      pollIntervalMs: 0,
      timeoutMs: 0,
      probePort: () => Effect.succeed(false),
    }));

    expect(error.message).toMatch(/x11vnc did not accept connections on port 5901.*caught signal: 11/);
    expect(computerUse.restartProcess).toHaveBeenCalledExactlyOnceWith("x11vnc");
  }).pipe(Effect.provide(ComputerUse.layer)));

  it.effect("requires explicit transport process health after stream recovery", () => Effect.gen(function* () {
    const computerUse = {
      ...healthy(),
      getProcessStatus: vi.fn(async (name: string) => ({
        processName: name,
        running: name === "x11vnc" || name === "novnc" ? undefined : true,
        status: name === "x11vnc" || name === "novnc" ? "starting" : "running",
      })),
    };

    const error = yield* Effect.flip(recoverStream(computerUse, {
      pollIntervalMs: 0,
      timeoutMs: 0,
      probePort: () => Effect.succeed(true),
    }));

    expect(error.message).toMatch(/x11vnc.*status=starting.*novnc.*status=starting/);
  }).pipe(Effect.provide(ComputerUse.layer)));
});
