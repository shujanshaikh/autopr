import { isDockSandbox } from "@autopr/shared/dock";
import { Cache, Context, Duration, Effect, Exit, Layer } from "effect";

import { Keyed } from "../internal/keyed";
import {
  BoatApi,
  type BoatSandbox,
  type SandboxStreamSurface,
  boatHandle,
  boatHostPort,
  boatSandbox,
  boatState,
  boatStreamUrl,
  createBoatSandbox,
  forkBoatSandbox,
  isRunning,
  sandboxStatus,
  saveBoatSnapshot,
  startBoatSandbox,
} from "./boat";
import { connectDevice, dockConnection, removeFromDevice } from "./dock";
import { SandboxError, SandboxRefused, SandboxRuntimeNotStartedError } from "./errors";
import type {
  CreateSandboxOptions,
  SandboxHandle,
  SandboxSession,
  SandboxSessionOptions,
  SandboxStatus,
  SdkSandboxHandle,
} from "./handle";

const CONNECTION_CACHE = Duration.seconds(5);
const CACHE_CAPACITY = 1_024;

export interface SandboxConnection {
  readonly sandbox: SandboxHandle;
  readonly sdk: SdkSandboxHandle;
}

export class Sandboxes extends Context.Service<Sandboxes, {
  create(options: CreateSandboxOptions): Effect.Effect<SandboxHandle, SandboxError>;
  fork(sandboxId: string): Effect.Effect<SandboxHandle, SandboxError>;
  snapshot(sandboxId: string, name: string): Effect.Effect<string, SandboxError>;
  deleteSnapshot(name: string): Effect.Effect<void, SandboxError>;
  start(sandboxId: string): Effect.Effect<SandboxHandle, SandboxError>;
  status(sandboxId: string): Effect.Effect<SandboxStatus, SandboxError>;
  inspect(sandboxId: string): Effect.Effect<SandboxHandle, SandboxError>;
  delete(sandboxId: string): Effect.Effect<void, SandboxError>;
  connect(options: CreateSandboxOptions): Effect.Effect<SandboxConnection, SandboxError>;
  session(options: SandboxSessionOptions): Effect.Effect<SandboxSession, SandboxError>;
  streamUrl(sandboxId: string, surface: SandboxStreamSurface): Effect.Effect<string, SandboxError>;
  hostPort(sandboxId: string, port: number): Effect.Effect<string, SandboxError>;
}>()("@autopr/agent/sandbox/Sandboxes") {
  static readonly layerNoDeps = Layer.effect(Sandboxes, Effect.gen(function* () {
    const api = yield* BoatApi;
    const withApi = <A, E>(effect: Effect.Effect<A, E, BoatApi>) => Effect.provideService(effect, BoatApi, api);

    const handle = (sandbox: BoatSandbox) =>
      Effect.map(api.connect(sandbox.id), (box) => boatHandle(api, box, sandbox));

    const start = (sandboxId: string) => withApi(startBoatSandbox(sandboxId)).pipe(Effect.flatMap(handle));

    const handleOrDestroy = (sandbox: BoatSandbox) =>
      handle(sandbox).pipe(Effect.onError(() => api.destroy(sandbox.id).pipe(Effect.ignore)));

    const create = (options: CreateSandboxOptions) =>
      options.sandboxId
        ? start(options.sandboxId)
        : withApi(createBoatSandbox({ name: options.name, labels: options.labels, from: options.snapshot })).pipe(
          Effect.flatMap(handleOrDestroy),
        );

    const attach = (options: CreateSandboxOptions) =>
      Effect.flatMap(create(options), (sandbox) => Effect.map(sandbox.attach, (sdk): SandboxConnection => ({ sandbox, sdk })));

    const connections = yield* Cache.makeWith(({ payload }: Keyed<CreateSandboxOptions>) => attach(payload), {
      capacity: CACHE_CAPACITY,
      timeToLive: (exit) => Exit.isSuccess(exit) ? CONNECTION_CACHE : Duration.zero,
    });
    const connect = (options: CreateSandboxOptions) =>
      options.sandboxId ? Cache.get(connections, new Keyed(options.sandboxId, options)) : attach(options);

    const sessionConnections = yield* Cache.makeWith(({ payload }: Keyed<SandboxSessionOptions>) => connect(payload), {
      capacity: CACHE_CAPACITY,
      timeToLive: (exit) => Exit.isSuccess(exit) ? CONNECTION_CACHE : Duration.zero,
    });
    const session = (options: SandboxSessionOptions) =>
      Cache.get(sessionConnections, new Keyed(sessionKey(options), options)).pipe(
        Effect.map(({ sandbox, sdk }): SandboxSession => ({ sandbox, sdk, workDir: options.workDir })),
      );

    const forget = Effect.fnUntraced(function* (sandboxId: string) {
      yield* Cache.invalidate(connections, Keyed.forKey<CreateSandboxOptions>(sandboxId));
      for (const [key, { sandbox }] of Array.from(yield* Cache.entries(sessionConnections))) {
        if (sandbox.id === sandboxId) yield* Cache.invalidate(sessionConnections, key);
      }
    });

    const inspect = Effect.fnUntraced(function* (sandboxId: string) {
      const sandbox = yield* withApi(boatSandbox(sandboxId));
      if (!isRunning(sandbox.state)) {
        return yield* new SandboxError({ sandboxId, reason: new SandboxRuntimeNotStartedError(sandbox.state) });
      }
      return yield* handle(sandbox);
    });

    const attachDevice = (sandboxId: string) =>
      Effect.flatMap(connectDevice(sandboxId), (sandbox) => Effect.map(sandbox.attach, (sdk): SandboxConnection => ({ sandbox, sdk })));

    const onCloud = <A>(sandboxId: string, action: string, effect: Effect.Effect<A, SandboxError>) =>
      isDockSandbox(sandboxId)
        ? Effect.fail(new SandboxError({ sandboxId, reason: new SandboxRefused({ message: `A thread on a device cannot ${action}.` }) }))
        : effect;

    return Sandboxes.of({
      create: (options) => create(options).pipe(Effect.withSpan("Sandboxes.create")),
      fork: (sandboxId) => onCloud(sandboxId, "be forked", withApi(forkBoatSandbox(sandboxId)).pipe(Effect.flatMap(handleOrDestroy)))
        .pipe(Effect.withSpan("Sandboxes.fork")),
      snapshot: (sandboxId, name) => onCloud(sandboxId, "be snapshotted", withApi(saveBoatSnapshot(sandboxId, name)))
        .pipe(Effect.withSpan("Sandboxes.snapshot")),
      deleteSnapshot: (name) =>
        api.request("DELETE", "/saved-snapshots/{name}", { params: { name } }).pipe(
          Effect.asVoid,
          Effect.catchReason("SandboxError", "SandboxNotFound", () => Effect.void),
          Effect.withSpan("Sandboxes.deleteSnapshot"),
        ),
      start: (sandboxId) => (isDockSandbox(sandboxId) ? connectDevice(sandboxId) : start(sandboxId)).pipe(Effect.withSpan("Sandboxes.start")),
      status: (sandboxId) => (isDockSandbox(sandboxId)
        ? Effect.map(dockConnection(sandboxId), ({ connection }): SandboxStatus => ({ status: connection.online ? "started" : "stopped" }))
        : withApi(boatState(sandboxId)).pipe(Effect.map(sandboxStatus))).pipe(Effect.withSpan("Sandboxes.status")),
      inspect: (sandboxId) => (isDockSandbox(sandboxId) ? connectDevice(sandboxId) : inspect(sandboxId)).pipe(Effect.withSpan("Sandboxes.inspect")),
      delete: (sandboxId) => (isDockSandbox(sandboxId)
        ? removeFromDevice(sandboxId).pipe(Effect.catchReason("SandboxError", "SandboxNotFound", () => Effect.void))
        : api.destroy(sandboxId).pipe(Effect.ensuring(forget(sandboxId)))).pipe(Effect.withSpan("Sandboxes.delete")),
      connect: (options) => (options.sandboxId && isDockSandbox(options.sandboxId) ? attachDevice(options.sandboxId) : connect(options))
        .pipe(Effect.withSpan("Sandboxes.connect")),
      session: (options) => (options.sandboxId && isDockSandbox(options.sandboxId)
        ? Effect.map(attachDevice(options.sandboxId), ({ sandbox, sdk }): SandboxSession => ({ sandbox, sdk, workDir: options.workDir }))
        : session(options)).pipe(Effect.withSpan("Sandboxes.session")),
      streamUrl: (sandboxId, surface) => onCloud(sandboxId, "show a desktop", withApi(boatStreamUrl(sandboxId, surface)))
        .pipe(Effect.withSpan("Sandboxes.streamUrl")),
      hostPort: (sandboxId, port) => onCloud(sandboxId, "publish a port", withApi(boatHostPort(sandboxId, port)))
        .pipe(Effect.withSpan("Sandboxes.hostPort")),
    });
  }));

  static readonly layer = this.layerNoDeps.pipe(Layer.provide(BoatApi.layer));
}

function sessionKey({ cacheKey, sandboxId }: SandboxSessionOptions) {
  return cacheKey ?? (sandboxId ? `sandbox:${sandboxId}` : "new");
}
