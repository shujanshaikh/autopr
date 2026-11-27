import { Cache, Context, Duration, Effect, Exit, Layer } from "effect";

import { Keyed } from "../internal/keyed";
import { DaytonaSandboxes } from "./daytona";
import { E2BSandboxes } from "./e2b";
import { legacySandboxFailure, SandboxError, SandboxProviderFailure } from "./errors";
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
import { SdkSandboxes } from "./sdk-runtime";

const CONNECTION_CACHE = Duration.seconds(5);
const CACHE_CAPACITY = 1_024;

/** A running sandbox with Sandbox SDK attached. */
export interface SandboxConnection {
  readonly sandbox: SandboxHandle;
  readonly sdk: SdkSandboxHandle;
}

/**
 * Every provider's sandboxes behind one API, routed by provider ID.
 * Connections to one sandbox, and sessions with one cache key, are shared
 * while they are in flight and for a few seconds after.
 */
export class Sandboxes extends Context.Service<Sandboxes, {
  /** Starts `options.sandboxId`, or creates a sandbox with the options' name and labels. */
  create(options: CreateSandboxOptions): Effect.Effect<SandboxHandle, SandboxError>;
  /** Starts or resumes a sandbox. */
  start(target: SandboxTarget): Effect.Effect<SandboxHandle, SandboxError>;
  /** Stops or pauses a sandbox. Every provider keeps its disk, and `start` resumes it. */
  stop(target: SandboxTarget): Effect.Effect<void, SandboxError>;
  /** Reads a sandbox's state without starting it. */
  status(target: SandboxTarget): Effect.Effect<SandboxStatus, SandboxError>;
  /** A running sandbox, without starting it: fails with `SandboxRuntimeNotStartedError` otherwise. */
  inspect(target: SandboxTarget): Effect.Effect<SandboxHandle, SandboxError>;
  delete(target: SandboxTarget): Effect.Effect<void, SandboxError>;
  /** Creates or starts a sandbox and attaches Sandbox SDK. A new sandbox is deleted if attaching fails. */
  connect(options: CreateSandboxOptions): Effect.Effect<SandboxConnection, SandboxError>;
  /** The connected sandbox a run works in. Resolving it starts the sandbox when it is stopped. */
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
      const attached = yield* provider.attach(sandbox).pipe(
        // A sandbox this call provisioned is deleted when attaching is interrupted.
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
                    [legacySandboxFailure(error), legacySandboxFailure(cleanup)],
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

    // Sessions share a connection by key; each caller keeps its own work directory.
    const sessionConnections = yield* Cache.makeWith(({ payload }: Keyed<SandboxSessionOptions>) => connect(payload), {
      capacity: CACHE_CAPACITY,
      timeToLive: (exit) => Exit.isSuccess(exit) ? CONNECTION_CACHE : Duration.zero,
    });
    const session = (options: SandboxSessionOptions) =>
      Cache.get(sessionConnections, new Keyed(sessionKey(options), options)).pipe(
        Effect.map(({ sandbox, sdk }): SandboxSession => ({ provider: options.provider, sandbox, sdk, workDir: options.workDir })),
      );

    /** Forgets a sandbox's attachment and sessions, so the next connect or session starts it again. */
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

/** Sessions with one cache key share a connection; without one, a session per sandbox. */
function sessionKey({ provider, cacheKey, sandboxId }: SandboxSessionOptions) {
  return cacheKey ?? (sandboxId ? `${provider}:sandbox:${sandboxId}` : `${provider}:new`);
}
