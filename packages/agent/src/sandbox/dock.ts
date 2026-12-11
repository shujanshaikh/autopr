import { DOCK_FILE_BYTES, type DockFileInfo, type DockOp, type DockOpName } from "@autopr/shared/dock";
import { connectSandbox } from "@opencoredev/sandbox-sdk";
import type { ExecInput, Provider } from "@opencoredev/sandbox-sdk/provider";
import { Clock, Effect, Option } from "effect";

import { callDock, dockSdkError, type DockCallOptions, type DockTarget, RETRY, runDockCall } from "./dock-call";
import { DeviceLost, type DockConnection, DockLink, type DockRelay } from "./dock-link";
import { SandboxError, SandboxNotFound, SandboxOffline, SandboxProviderFailure, SandboxRefused } from "./errors";
import type { SandboxHandle, SdkSandboxHandle } from "./handle";
import { sdkCall, sdkReason } from "./sdk-attach";

const STAT_TTL_MS = 2_000;
const FILE_TIMEOUT_MS = 2 * 60_000;
const WORKTREE_TIMEOUT_MS = 10 * 60_000;
const REMOVE_TIMEOUT_MS = 5 * 60_000;
const SDK_ROOT = "/workspace";
const PORT_CHECK_TIMEOUT_MS = 10_000;

function inHome(home: string, path: string) {
  return path === SDK_ROOT || path.startsWith(`${SDK_ROOT}/`) ? `${home}${path.slice(SDK_ROOT.length)}` : path;
}

function pathsFrom(home: string, path: string): string[] {
  if (!path.startsWith(`${home}/`)) return [path];
  const segments = path.slice(home.length + 1).split("/").filter(Boolean);
  return segments.map((_, index) => `${home}/${segments.slice(0, index + 1).join("/")}`);
}

function fileStats(target: DockTarget, home: string) {
  const known = new Map<string, { readonly at: number; readonly info: DockFileInfo | null }>();

  const isWorktree = (path: string, info: DockFileInfo | null) =>
    info?.type === "directory" && path.startsWith(`${home}/`) && !path.includes("/", home.length + 1);

  const load = Effect.fnUntraced(function* (path: string) {
    const paths = pathsFrom(home, path).filter((entry) => known.get(entry)?.at !== Number.POSITIVE_INFINITY);
    if (paths.length === 0) return;
    const found = yield* callDock(target, { op: "stat", paths });
    const at = yield* Clock.currentTimeMillis;
    paths.forEach((entry, index) => {
      const info = found[index] ?? null;
      known.set(entry, { at: isWorktree(entry, info) ? Number.POSITIVE_INFINITY : at, info });
    });
  });

  const get = Effect.fnUntraced(function* (path: string) {
    if (home === path || home.startsWith(path === "/" ? path : `${path}/`)) {
      return { path, type: "directory", size: 0, modifiedAt: 0 } satisfies DockFileInfo as DockFileInfo;
    }
    const cached = known.get(path);
    if (!cached || (yield* Clock.currentTimeMillis) - cached.at > STAT_TTL_MS) yield* load(path);
    const info = known.get(path)?.info;
    return info ?? (yield* Effect.fail(dockSdkError(target.sandboxId, "file_not_found", `No file exists at ${path}.`)));
  });

  const clear = () => known.forEach(({ at }, path) => {
    if (at !== Number.POSITIVE_INFINITY) known.delete(path);
  });

  return { load, get, clear };
}

type FileStats = ReturnType<typeof fileStats>;

function dockProvider(target: DockTarget, home: string, stats: FileStats): Provider {
  const info = { id: target.sandboxId, labels: {}, state: "running" as const, createdAt: 0 };
  const call = <Name extends DockOpName>(op: Extract<DockOp, { op: Name }>, options?: DockCallOptions, signal?: AbortSignal) =>
    runDockCall(target.sandboxId, callDock(target, op, options), signal);
  const changed = <Name extends DockOpName>(op: Extract<DockOp, { op: Name }>, options?: DockCallOptions, signal?: AbortSignal) =>
    runDockCall(target.sandboxId, Effect.ensuring(callDock(target, op, options), Effect.sync(stats.clear)), signal);
  const readRange = (path: string, offset: number, length: number) => runDockCall(target.sandboxId, Effect.gen(function* () {
    const parts: Uint8Array[] = [];
    let read = 0;
    while (read < length) {
      const before = read;
      const { size } = yield* callDock(target, {
        op: "read",
        path: inHome(home, path),
        offset: offset + read,
        length: Math.min(DOCK_FILE_BYTES, length - read),
      }, {
        timeoutMs: FILE_TIMEOUT_MS,
        onOutput: (_, data) => {
          parts.push(data);
          read += data.byteLength;
        },
      });
      if (read === before || offset + read >= size) break;
    }
    return new Uint8Array(Buffer.concat(parts));
  }));
  const write = (path: string, data: Uint8Array, mode: number | undefined) => runDockCall(target.sandboxId, Effect.gen(function* () {
    for (let offset = 0; offset === 0 || offset < data.byteLength; offset += DOCK_FILE_BYTES) {
      yield* callDock(target, {
        op: "write",
        path: inHome(home, path),
        append: offset > 0,
        ...(mode === undefined ? {} : { mode }),
      }, { input: data.subarray(offset, offset + DOCK_FILE_BYTES), timeoutMs: FILE_TIMEOUT_MS });
    }
  }).pipe(Effect.ensuring(Effect.sync(stats.clear))));
  const unsupported = () => Promise.reject(dockSdkError(target.sandboxId, "unsupported", "A device cannot do this."));

  return {
    name: "dock",
    keyMode: "exact",
    commandShell: "bash",
    previewMode: "placeholder",
    inlineActivity: true,
    processRecordRoot: `${home}/.autopr/processes`,
    capabilities: new Set(),
    create: unsupported,
    find: async () => info,
    connect: async () => info,
    list: async () => [info],
    destroy: unsupported,
    exec: (_id, input) => {
      const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
      return changed({
        op: "exec",
        command: input.command,
        cwd: inHome(home, input.cwd),
        env: input.env,
        timeoutMs: input.timeoutMs,
      }, {
        ...(input.stdin === undefined ? {} : { input: new TextEncoder().encode(input.stdin) }),
        timeoutMs: input.timeoutMs,
        onOutput: (stream = "stdout", data) => {
          const text = decoders[stream].decode(data, { stream: true });
          if (text) input.onChunk({ stream, text });
        },
      }, input.signal).catch((error: unknown) => {
        if (input.signal?.aborted) return { exitCode: null, timedOut: true };
        throw error;
      });
    },
    startProcess: async (_id, input: Omit<ExecInput, "timeoutMs">) => {
      const { pid } = await call({ op: "spawn", command: input.command, cwd: inHome(home, input.cwd), env: input.env });
      return {
        pid,
        wait: () => new Promise(() => undefined),
        stop: async ({ graceMs }) => {
          await call({ op: "kill", pid, graceMs });
        },
      };
    },
    files: {
      writeCreatesParents: true,
      writeSupportsMode: true,
      read: (_id, path) => readRange(path, 0, Number.POSITIVE_INFINITY),
      readRange: (_id, path, { offset, length }) => readRange(path, offset, length),
      write: (_id, path, data, options) => write(path, data, options?.mode),
      list: async (_id, path) => [...await call({ op: "list", path: inHome(home, path) })],
      stat: (_id, path) => runDockCall(target.sandboxId, stats.get(inHome(home, path))),
      remove: async (_id, path, { recursive }) => {
        await changed({ op: "remove", path: inHome(home, path), recursive });
      },
      mkdir: async (_id, path) => {
        await changed({ op: "mkdir", path: inHome(home, path) });
      },
    },
    previewUrl: async (_id, port) => {
      const { exitCode } = await call({
        op: "exec",
        command: `for _ in {1..20}; do (exec 3<>/dev/tcp/localhost/${port}) 2>/dev/null && exit 0; sleep 0.1; done; exit 1`,
        cwd: home,
        env: {},
        timeoutMs: PORT_CHECK_TIMEOUT_MS,
      }, { timeoutMs: PORT_CHECK_TIMEOUT_MS });
      if (exitCode !== 0) throw dockSdkError(target.sandboxId, "port_not_ready", `Nothing answers on port ${port}.`);
      return { url: `http://localhost:${port}` };
    },
    native: () => ({}),
  };
}

const currentRelay = Effect.flatMap(Effect.service(DockLink), Option.match({
  onNone: () => Effect.fail(new SandboxError({ reason: new SandboxRefused({ message: "Devices are not available here." }) })),
  onSome: (relay: DockRelay) => Effect.succeed(relay),
}));

export const dockConnection = Effect.fnUntraced(function* (sandboxId: string) {
  const relay = yield* currentRelay;
  const connection = yield* relay.connection({ sandboxId }).pipe(
    Effect.retry({ ...RETRY, while: (error) => !error.code }),
    Effect.mapError((cause) =>
      new SandboxError({ sandboxId, reason: new SandboxProviderFailure({ message: "Could not check this thread's device.", cause }) })),
  );
  if (!connection) {
    return yield* new SandboxError({ sandboxId, reason: new SandboxNotFound({ message: "This thread's device is no longer paired. Choose Continue on cloud in the thread menu." }) });
  }
  return { relay, connection };
});

const callFailed = (sandboxId: string) => (cause: unknown) => new SandboxError({ sandboxId, reason: sdkReason(cause) });

const deviceHandle = (relay: DockRelay, sandboxId: string, connection: DockConnection, onLost: DockTarget["onLost"]) => {
  const { home, name } = connection;
  const target: DockTarget = { relay, sandboxId, name, onLost };
  const stats = fileStats(target, home);
  return {
    target,
    handle: {
      id: sandboxId,
      name,
      labels: {},
      home,
      keepAlive: Effect.void,
      attach: sdkCall(sandboxId, async () =>
        await connectSandbox(dockProvider(target, home, stats), sandboxId, { recoverSecrets: false }) as unknown as SdkSandboxHandle),
      device: {
        name,
        prime: (path) => Effect.ignore(stats.load(path.startsWith("/") ? path : `${home}/${path}`)),
        prepareWorktree: (request) =>
          callDock(target, { op: "prepareWorktree", ...request }, { timeoutMs: WORKTREE_TIMEOUT_MS }).pipe(Effect.mapError(callFailed(sandboxId))),
      },
    } satisfies SandboxHandle,
  };
};

export const connectDevice = Effect.fnUntraced(function* (sandboxId: string) {
  const { relay, connection } = yield* dockConnection(sandboxId);
  const onLost = yield* Effect.service(DeviceLost);
  if (!connection.online && Option.isNone(onLost)) {
    return yield* new SandboxError({ sandboxId, reason: new SandboxOffline({ message: `${connection.name} is offline. Run "autopr dock" on it, then try again.` }) });
  }
  return deviceHandle(relay, sandboxId, connection, onLost).handle;
});

export const removeFromDevice = Effect.fnUntraced(function* (sandboxId: string) {
  const { relay, connection } = yield* dockConnection(sandboxId);
  const { target } = deviceHandle(relay, sandboxId, connection, Option.none());
  yield* Effect.mapError(
    callDock(target, { op: "removeWorktree", home: connection.home }, { timeoutMs: REMOVE_TIMEOUT_MS }),
    callFailed(sandboxId),
  );
});
