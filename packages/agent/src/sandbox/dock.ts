import { DOCK_FILE_BYTES } from "@autopr/shared/dock";
import type { DockFileInfo, DockOpName, DockRequest } from "@autopr/shared/dock-protocol";
import { connectSandbox, type SandboxError as SdkError } from "@opencoredev/sandbox-sdk";
import type { ExecInput, Provider } from "@opencoredev/sandbox-sdk/provider";
import { Bytes, Clock, Effect, HashMap, Option, Ref } from "effect";

import { callDock, dockSdkError, type DockCallOptions, type DockTarget, RETRY, runDockCall } from "./dock-call";
import { DeviceLost, DockLink, type DockRelay } from "./dock-link";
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

interface KnownFile {
  readonly at: number;
  readonly info: DockFileInfo | null;
}

const isLasting = ({ at }: KnownFile) => at === Number.POSITIVE_INFINITY;

const fileStats = Effect.fnUntraced(function* (target: DockTarget, home: string) {
  const known = yield* Ref.make(HashMap.empty<string, KnownFile>());

  const isWorktree = (path: string, info: DockFileInfo | null) =>
    info?.type === "directory" && path.startsWith(`${home}/`) && !path.includes("/", home.length + 1);

  const load = Effect.fnUntraced(function* (path: string) {
    const before = yield* Ref.get(known);
    const paths = pathsFrom(home, path).filter((entry) => !Option.exists(HashMap.get(before, entry), isLasting));
    if (paths.length === 0) return;
    const found = yield* callDock(target, { op: "stat", paths });
    const at = yield* Clock.currentTimeMillis;
    yield* Ref.update(known, HashMap.setMany(paths.map((entry, index): [string, KnownFile] => {
      const info = found[index] ?? null;
      return [entry, { at: isWorktree(entry, info) ? Number.POSITIVE_INFINITY : at, info }];
    })));
  });

  const get = Effect.fnUntraced(function* (path: string) {
    if (home === path || home.startsWith(path === "/" ? path : `${path}/`)) {
      return { path, type: "directory", size: 0, modifiedAt: 0 } satisfies DockFileInfo as DockFileInfo;
    }
    const now = yield* Clock.currentTimeMillis;
    const isFresh = Option.exists(HashMap.get(yield* Ref.get(known), path), ({ at }) => now - at <= STAT_TTL_MS);
    if (!isFresh) yield* load(path);
    const file = HashMap.get(yield* Ref.get(known), path);
    if (Option.isSome(file) && file.value.info) return file.value.info;
    return yield* Effect.fail(dockSdkError(target.sandboxId, "file_not_found", `No file exists at ${path}.`));
  });

  const clear = Ref.update(known, HashMap.filter(isLasting));

  return { load, get, clear };
});

type FileStats = Effect.Success<ReturnType<typeof fileStats>>;

function dockProvider(target: DockTarget, home: string, stats: FileStats): Provider {
  const info = { id: target.sandboxId, labels: {}, state: "running" as const, createdAt: 0 };
  const run = <A>(work: Effect.Effect<A, SdkError>, signal?: AbortSignal) => runDockCall(target.sandboxId, work, signal);
  const call = <Name extends DockOpName>(op: { readonly op: Name } & DockRequest<Name>, options?: DockCallOptions) => callDock<Name>(target, op, options);
  const changing = Effect.ensuring(stats.clear);
  const readRange = (path: string, offset: number, length: number) => run(Effect.gen(function* () {
    const parts: Uint8Array[] = [];
    let read = 0;
    while (read < length) {
      const before = read;
      const { size } = yield* call({
        op: "read",
        path: inHome(home, path),
        offset: offset + read,
        length: Math.min(DOCK_FILE_BYTES, length - read),
      }, {
        timeoutMs: FILE_TIMEOUT_MS,
        onOutput: (_, data) => Effect.sync(() => {
          parts.push(data);
          read += data.byteLength;
        }),
      });
      if (read === before || offset + read >= size) break;
    }
    return Bytes.concat(parts);
  }));
  const write = (path: string, data: Uint8Array, mode: number | undefined) => run(Effect.gen(function* () {
    for (let offset = 0; offset === 0 || offset < data.byteLength; offset += DOCK_FILE_BYTES) {
      yield* call({
        op: "write",
        path: inHome(home, path),
        append: offset > 0,
        ...(mode === undefined ? {} : { mode }),
      }, { input: data.subarray(offset, offset + DOCK_FILE_BYTES), timeoutMs: FILE_TIMEOUT_MS });
    }
  }).pipe(changing));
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
      const work = call({
        op: "exec",
        command: input.command,
        cwd: inHome(home, input.cwd),
        env: input.env,
        timeoutMs: input.timeoutMs,
      }, {
        ...(input.stdin === undefined ? {} : { input: new TextEncoder().encode(input.stdin) }),
        timeoutMs: input.timeoutMs,
        onOutput: (stream = "stdout", data) => Effect.sync(() => {
          const text = decoders[stream].decode(data, { stream: true });
          if (text) input.onChunk({ stream, text });
        }),
      });
      return run(changing(work), input.signal).catch((error: unknown) => {
        if (input.signal?.aborted) return { exitCode: null, timedOut: true };
        throw error;
      });
    },
    startProcess: async (_id, input: Omit<ExecInput, "timeoutMs">) => {
      const { pid } = await run(call({ op: "spawn", command: input.command, cwd: inHome(home, input.cwd), env: input.env }));
      return {
        pid,
        wait: () => new Promise(() => undefined),
        stop: async ({ graceMs }) => {
          await run(call({ op: "kill", pid, graceMs }));
        },
      };
    },
    files: {
      writeCreatesParents: true,
      writeSupportsMode: true,
      read: (_id, path) => readRange(path, 0, Number.POSITIVE_INFINITY),
      readRange: (_id, path, { offset, length }) => readRange(path, offset, length),
      write: (_id, path, data, options) => write(path, data, options?.mode),
      list: async (_id, path) => [...await run(call({ op: "list", path: inHome(home, path) }))],
      stat: (_id, path) => run(stats.get(inHome(home, path))),
      remove: async (_id, path, { recursive }) => {
        await run(changing(call({ op: "remove", path: inHome(home, path), recursive })));
      },
      mkdir: async (_id, path) => {
        await run(changing(call({ op: "mkdir", path: inHome(home, path) })));
      },
    },
    previewUrl: async (_id, port) => {
      const { exitCode } = await run(call({
        op: "exec",
        command: `for _ in {1..20}; do (exec 3<>/dev/tcp/localhost/${port}) 2>/dev/null && exit 0; sleep 0.1; done; exit 1`,
        cwd: home,
        env: {},
        timeoutMs: PORT_CHECK_TIMEOUT_MS,
      }, { timeoutMs: PORT_CHECK_TIMEOUT_MS }));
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

const deviceHandle = Effect.fnUntraced(function* (target: DockTarget, home: string) {
  const { name, sandboxId } = target;
  const stats = yield* fileStats(target, home);
  return {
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
  } satisfies SandboxHandle as SandboxHandle;
});

export const connectDevice = Effect.fnUntraced(function* (sandboxId: string) {
  const { relay, connection } = yield* dockConnection(sandboxId);
  const onLost = yield* Effect.service(DeviceLost);
  if (!connection.online && Option.isNone(onLost)) {
    return yield* new SandboxError({ sandboxId, reason: new SandboxOffline({ message: `${connection.name} is offline. Run "autopr dock" on it, then try again.` }) });
  }
  return yield* deviceHandle({ relay, sandboxId, name: connection.name, onLost }, connection.home);
});

export const removeFromDevice = Effect.fnUntraced(function* (sandboxId: string) {
  const { relay, connection } = yield* dockConnection(sandboxId);
  yield* Effect.mapError(
    callDock({ relay, sandboxId, name: connection.name, onLost: Option.none() }, { op: "removeWorktree", home: connection.home }, { timeoutMs: REMOVE_TIMEOUT_MS }),
    callFailed(sandboxId),
  );
});
