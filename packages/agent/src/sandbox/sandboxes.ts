import { hasCapability } from "@opencoredev/sandbox-sdk";
import { Cache, Context, Duration, Effect, Exit, Layer, type Option } from "effect";

import { Keyed } from "../internal/keyed";
import { DaytonaSandboxes } from "./daytona";
import { E2BSandboxes } from "./e2b";
import { underlyingFailure, SandboxError, SandboxProviderFailure } from "./errors";
import type {
  CreateSandboxOptions,
  SandboxDriver,
  SandboxHandle,
  SandboxSession,
  SandboxSessionOptions,
  SandboxStatus,
  SandboxTarget,
  SdkSandboxHandle,
} from "./handle";
import type { SandboxProvider } from "./repo-path";
import { sdkCall } from "./sdk-attach";
import { SdkSandboxes } from "./sdk-runtime";

const CONNECTION_CACHE = Duration.seconds(5);
const CACHE_CAPACITY = 1_024;

export interface SandboxConnection {
  readonly sandbox: SandboxHandle;
  readonly sdk: SdkSandboxHandle;
}

export class Sandboxes extends Context.Service<Sandboxes, {
  create(options: CreateSandboxOptions): Effect.Effect<SandboxHandle, SandboxError>;
  fork(target: SandboxTarget): Effect.Effect<Option.Option<SandboxHandle>, SandboxError>;
  snapshotCapable(provider: SandboxProvider): Effect.Effect<boolean>;
  snapshot(target: SandboxTarget): Effect.Effect<string | undefined, SandboxError>;
  deleteSnapshot(provider: SandboxProvider, snapshotId: string): Effect.Effect<void, SandboxError>;
  start(target: SandboxTarget): Effect.Effect<SandboxHandle, SandboxError>;
  stop(target: SandboxTarget): Effect.Effect<void, SandboxError>;
  status(target: SandboxTarget): Effect.Effect<SandboxStatus, SandboxError>;
  inspect(target: SandboxTarget): Effect.Effect<SandboxHandle, SandboxError>;
  delete(target: SandboxTarget): Effect.Effect<void, SandboxError>;
  connect(options: CreateSandboxOptions): Effect.Effect<SandboxConnection, SandboxError>;
  session(options: SandboxSessionOptions): Effect.Effect<SandboxSession, SandboxError>;
}>()("@autopr/agent/sandbox/Sandboxes") {
  static readonly layerNoDeps = Layer.effect(Sandboxes, Effect.gen(function* () {
    const daytona = yield* DaytonaSandboxes;
    const e2b = yield* E2BSandboxes;
    const sdk = yield* SdkSandboxes;
    const driver = (provider: SandboxProvider): SandboxDriver =>
      provider === "daytona" ? daytona : provider === "e2b" ? e2b : sdk;

    const create = (options: CreateSandboxOptions) =>
      options.sandboxId
        ? driver(options.provider).start({ provider: options.provider, sandboxId: options.sandboxId })
        : driver(options.provider).create(options);

    const attach = Effect.fnUntraced(function* (options: CreateSandboxOptions) {
      const provider = driver(options.provider);
      const sandbox = yield* create(options);
      const attached = yield* sandbox.attach.pipe(
        Effect.onInterrupt(() => options.sandboxId
          ? Effect.void
          : provider.delete({ provider: options.provider, sandboxId: sandbox.id }).pipe(Effect.ignore)),
        Effect.catch((error) => {
          if (options.sandboxId) return Effect.fail(error);
          return provider.delete({ provider: options.provider, sandboxId: sandbox.id }).pipe(
            Effect.matchEffect({
              onSuccess: () => Effect.fail(error),
              onFailure: (cleanup) => Effect.fail(new SandboxError({
                provider: options.provider,
                sandboxId: sandbox.id,
                reason: new SandboxProviderFailure({
                  message: "Sandbox SDK connection failed and cleanup did not complete.",
                  cause: new AggregateError(
                    [underlyingFailure(error), underlyingFailure(cleanup)],
                    "Sandbox SDK connection failed and cleanup did not complete.",
                  ),
                }),
              })),
            }),
          );
        }),
      );
      return { sandbox, sdk: attached } satisfies SandboxConnection;
    });

    const connections = yield* Cache.makeWith(({ payload }: Keyed<CreateSandboxOptions>) => attach(payload), {
      capacity: CACHE_CAPACITY,
      timeToLive: (exit) => Exit.isSuccess(exit) ? CONNECTION_CACHE : Duration.zero,
    });
    const connect = (options: CreateSandboxOptions) =>
      options.sandboxId
        ? Cache.get(connections, new Keyed(`${options.provider}:${options.sandboxId}`, options))
        : attach(options);

    const sessionConnections = yield* Cache.makeWith(({ payload }: Keyed<SandboxSessionOptions>) => connect(payload), {
      capacity: CACHE_CAPACITY,
      timeToLive: (exit) => Exit.isSuccess(exit) ? CONNECTION_CACHE : Duration.zero,
    });
    const session = (options: SandboxSessionOptions) =>
      Cache.get(sessionConnections, new Keyed(sessionKey(options), options)).pipe(
        Effect.map(({ sandbox, sdk }): SandboxSession => ({ provider: options.provider, sandbox, sdk, workDir: options.workDir })),
      );

    const forget = Effect.fnUntraced(function* (target: SandboxTarget) {
      yield* Cache.invalidate(connections, Keyed.forKey<CreateSandboxOptions>(`${target.provider}:${target.sandboxId}`));
      for (const [key, { sandbox }] of Array.from(yield* Cache.entries(sessionConnections))) {
        if (sandbox.provider === target.provider && sandbox.id === target.sandboxId) {
          yield* Cache.invalidate(sessionConnections, key);
        }
      }
    });

    return Sandboxes.of({
      create: (options) => create(options).pipe(Effect.withSpan("Sandboxes.create")),
      fork: (target) => (driver(target.provider).fork?.(target) ?? Effect.succeedNone).pipe(Effect.withSpan("Sandboxes.fork")),
      snapshotCapable: (provider) => driver(provider).snapshotCapable(provider),
      snapshot: (target) => connect(target).pipe(
        Effect.flatMap(({ sdk }) => Effect.flatMap(driver(target.provider).snapshotCapable(target.provider), (capable) =>
          capable && hasCapability(sdk, "snapshot")
            ? (driver(target.provider).beforeSnapshot?.(target).pipe(Effect.ensuring(forget(target))) ?? Effect.void).pipe(
              Effect.andThen(sdkCall(target.provider, target.sandboxId, () => sdk.snapshot())),
              Effect.map(({ id }): string | undefined => id),
            )
            : Effect.succeed(undefined))),
        Effect.withSpan("Sandboxes.snapshot"),
      ),
      deleteSnapshot: (provider, snapshotId) => driver(provider).deleteSnapshot(provider, snapshotId),
      start: (target) => driver(target.provider).start(target),
      stop: (target) => driver(target.provider).stop(target).pipe(Effect.ensuring(forget(target))),
      status: (target) => driver(target.provider).status(target),
      inspect: (target) => driver(target.provider).inspect(target),
      delete: (target) => driver(target.provider).delete(target).pipe(Effect.ensuring(forget(target))),
      connect: (options) => connect(options).pipe(Effect.withSpan("Sandboxes.connect")),
      session: (options) => session(options).pipe(Effect.withSpan("Sandboxes.session")),
    });
  }));

  static readonly layer = this.layerNoDeps.pipe(
    Layer.provideMerge(Layer.mergeAll(DaytonaSandboxes.layer, E2BSandboxes.layer, SdkSandboxes.layer)),
  );
}

function sessionKey({ provider, cacheKey, sandboxId }: SandboxSessionOptions) {
  return cacheKey ?? (sandboxId ? `${provider}:sandbox:${sandboxId}` : `${provider}:new`);
}
