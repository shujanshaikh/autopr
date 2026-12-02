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
  boatUsage,
  createBoatSandbox,
  forkBoatSandbox,
  isRunning,
  replaceBoatSandboxEnv,
  sandboxStatus,
  saveBoatSnapshot,
  startBoatSandbox,
  stopBoatSandbox,
} from "./boat";
import { SandboxError, SandboxRuntimeNotStartedError } from "./errors";
import type {
  CreateSandboxOptions,
  SandboxHandle,
  SandboxSession,
  SandboxSessionOptions,
  SandboxStatus,
  SandboxUsage,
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
  fork(sandboxId: string, env?: Record<string, string>): Effect.Effect<SandboxHandle, SandboxError>;
  snapshot(sandboxId: string, name: string): Effect.Effect<string, SandboxError>;
  deleteSnapshot(name: string): Effect.Effect<void, SandboxError>;
  start(sandboxId: string): Effect.Effect<SandboxHandle, SandboxError>;
  stop(sandboxId: string): Effect.Effect<void, SandboxError>;
  replaceEnv(sandboxId: string, env: Record<string, string>): Effect.Effect<boolean, SandboxError>;
  status(sandboxId: string): Effect.Effect<SandboxStatus, SandboxError>;
  inspect(sandboxId: string): Effect.Effect<SandboxHandle, SandboxError>;
  delete(sandboxId: string): Effect.Effect<void, SandboxError>;
  connect(options: CreateSandboxOptions): Effect.Effect<SandboxConnection, SandboxError>;
  session(options: SandboxSessionOptions): Effect.Effect<SandboxSession, SandboxError>;
  streamUrl(sandboxId: string, surface: SandboxStreamSurface): Effect.Effect<string, SandboxError>;
  hostPort(sandboxId: string, port: number): Effect.Effect<string, SandboxError>;
  usage(sandboxId: string): Effect.Effect<SandboxUsage, SandboxError>;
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
        : withApi(createBoatSandbox({ name: options.name, labels: options.labels, from: options.snapshot, env: options.env })).pipe(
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

    return Sandboxes.of({
      create: (options) => create(options).pipe(Effect.withSpan("Sandboxes.create")),
      fork: (sandboxId, env) => withApi(forkBoatSandbox(sandboxId, env)).pipe(Effect.flatMap(handleOrDestroy), Effect.withSpan("Sandboxes.fork")),
      snapshot: (sandboxId, name) => withApi(saveBoatSnapshot(sandboxId, name)).pipe(Effect.withSpan("Sandboxes.snapshot")),
      deleteSnapshot: (name) =>
        api.request("DELETE", "/saved-snapshots/{name}", { params: { name } }).pipe(
          Effect.asVoid,
          Effect.catchReason("SandboxError", "SandboxNotFound", () => Effect.void),
          Effect.withSpan("Sandboxes.deleteSnapshot"),
        ),
      start: (sandboxId) => start(sandboxId).pipe(Effect.withSpan("Sandboxes.start")),
      stop: (sandboxId) => withApi(stopBoatSandbox(sandboxId)).pipe(
        Effect.ensuring(forget(sandboxId)),
        Effect.withSpan("Sandboxes.stop"),
      ),
      replaceEnv: (sandboxId, env) => withApi(replaceBoatSandboxEnv(sandboxId, env)).pipe(
        Effect.ensuring(forget(sandboxId)),
        Effect.withSpan("Sandboxes.replaceEnv"),
      ),
      status: (sandboxId) => withApi(boatState(sandboxId)).pipe(Effect.map(sandboxStatus), Effect.withSpan("Sandboxes.status")),
      inspect: (sandboxId) => inspect(sandboxId).pipe(Effect.withSpan("Sandboxes.inspect")),
      delete: (sandboxId) => api.destroy(sandboxId).pipe(Effect.ensuring(forget(sandboxId)), Effect.withSpan("Sandboxes.delete")),
      connect: (options) => connect(options).pipe(Effect.withSpan("Sandboxes.connect")),
      session: (options) => session(options).pipe(Effect.withSpan("Sandboxes.session")),
      streamUrl: (sandboxId, surface) => withApi(boatStreamUrl(sandboxId, surface)).pipe(Effect.withSpan("Sandboxes.streamUrl")),
      hostPort: (sandboxId, port) => withApi(boatHostPort(sandboxId, port)).pipe(Effect.withSpan("Sandboxes.hostPort")),
      usage: (sandboxId) => withApi(boatUsage(sandboxId)).pipe(Effect.withSpan("Sandboxes.usage")),
    });
  }));

  static readonly layer = this.layerNoDeps.pipe(Layer.provide(BoatApi.layer));
}

function sessionKey({ cacheKey, sandboxId }: SandboxSessionOptions) {
  return cacheKey ?? (sandboxId ? `sandbox:${sandboxId}` : "new");
}
