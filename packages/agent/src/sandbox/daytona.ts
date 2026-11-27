import {
  Daytona,
  DaytonaNotFoundError,
  DaytonaRateLimitError,
  DaytonaTimeoutError,
  type Sandbox as NativeDaytonaSandbox,
} from "@daytona/sdk";
import { daytona } from "@opencoredev/sandbox-sdk/daytona";
import { Cache, Clock, Config, Context, Duration, Effect, Exit, Layer, Option, Predicate, Redacted, Schedule, Schema } from "effect";

import { fromPromiseComputerUse } from "./computer-use";
import {
  SandboxError,
  SandboxNotFound,
  SandboxProviderFailure,
  SandboxRateLimited,
  SandboxRefused,
  SandboxRuntimeNotStartedError,
  SandboxStateChangeInProgress,
  SandboxTimeout,
  errorMessage,
  type SandboxErrorReason,
} from "./errors";
import type { NativeShell, SandboxDesktop, SandboxDriver, SandboxHandle, SandboxRuntimeStatus, SandboxTarget } from "./handle";
import { SANDBOX_IDLE_MINUTES } from "./repo-path";
import { attachNativeSandbox } from "./sdk-attach";

const DEFAULT_DAYTONA_SNAPSHOT = "autopr-cua";
const SANDBOX_AUTO_ARCHIVE_INTERVAL_MINUTES = 2 * 60;
const SANDBOX_START_TIMEOUT_SECONDS = 120;
const SANDBOX_START_POLL = Duration.seconds(1);
const SANDBOX_DELETE_TIMEOUT_SECONDS = 120;
const SANDBOX_DELETE_POLL = Duration.seconds(2);
const SANDBOX_LOOKUP_CACHE = Duration.seconds(5);
const STARTED_CACHE_CAPACITY = 1_024;

/**
 * Daytona reports throttling and in-progress transitions with HTTP statuses
 * its SDK does not always type, so the message is the remaining signal.
 */
function daytonaReason(cause: unknown): SandboxErrorReason {
  const message = errorMessage(cause);
  const lower = message.toLowerCase();
  const statuses = (["statusCode", "status", "code"] as const)
    .map((field) => Predicate.hasProperty(cause, field) ? String(cause[field]) : undefined);
  if (
    cause instanceof DaytonaRateLimitError
    || (cause instanceof Error && cause.name === "DaytonaRateLimitError")
    || statuses.includes("429")
    || lower.includes("too many requests")
    || lower.includes("throttlerexception")
  ) {
    return new SandboxRateLimited({ message, cause });
  }
  if (lower.includes("state change in progress")) return new SandboxStateChangeInProgress({ message, cause });
  if (cause instanceof DaytonaTimeoutError || (cause instanceof Error && cause.name === "DaytonaTimeoutError")) {
    return new SandboxTimeout({ message, cause });
  }
  if (cause instanceof DaytonaNotFoundError || lower.includes("not found") || lower.includes("404")) {
    return new SandboxNotFound({ message, cause });
  }
  return new SandboxProviderFailure({ message, cause });
}

/** Wraps one Daytona SDK call, keeping what it threw as the reason's cause. */
export function daytonaCall<A>(sandboxId: string | undefined, operation: () => PromiseLike<A>) {
  return Effect.tryPromise({
    try: async () => await operation(),
    catch: (cause) => new SandboxError({ provider: "daytona", sandboxId, reason: daytonaReason(cause) }),
  });
}

/**
 * Runs `effect` until the epoch-millisecond `deadline`: rate limits back off
 * from one second, doubling to a ten-second cap while the next delay still
 * ends before the deadline, and an in-progress state change is retried every `poll`.
 */
function retryUntil(deadline: number, poll: Duration.Duration) {
  const rateLimitBackoff = Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("10 seconds")]).pipe(
    Schedule.setInputType<SandboxError>(),
    Schedule.while(({ input, now, duration }) =>
      input.reason._tag === "SandboxRateLimited" && now + Duration.toMillis(duration) <= deadline),
  );
  const stateChangePolling = Schedule.spaced(poll).pipe(
    Schedule.setInputType<SandboxError>(),
    Schedule.while(({ input, now }) => input.reason._tag === "SandboxStateChangeInProgress" && now < deadline),
  );
  return <A, R>(effect: Effect.Effect<A, SandboxError, R>) =>
    effect.pipe(Effect.retry(rateLimitBackoff), Effect.retry(stateChangePolling));
}

/** Whole seconds left until `deadline`, at least one. */
const secondsUntil = (deadline: number) =>
  Effect.map(Clock.currentTimeMillis, (now) => Math.max(1, Math.ceil((deadline - now) / 1_000)));

function normalizeStatus(state: string | undefined): SandboxRuntimeStatus {
  const normalized = state?.toLowerCase();
  if (normalized === "started" || normalized === "running") return "started";
  if (normalized === "archived") return "archived";
  if (normalized === "stopped" || normalized === "stopping") return "stopped";
  return "unknown";
}

const RecordingList = Schema.Struct({ recordings: Schema.optional(Schema.Array(Schema.Unknown)) });
const decodeRecordingList = Schema.decodeUnknownOption(RecordingList);

function daytonaDesktop(sandbox: NativeDaytonaSandbox): SandboxDesktop {
  const call = <A>(operation: () => PromiseLike<A>) => daytonaCall(sandbox.id, operation);
  const recording = sandbox.computerUse.recording;
  return {
    computerUse: fromPromiseComputerUse(sandbox.computerUse, call),
    recordings: {
      start: (label) => call(() => recording.start(label)),
      stop: (recordingId) => call(() => recording.stop(recordingId)),
      get: (recordingId) => call(() => recording.get(recordingId)),
      list: call(() => recording.list()).pipe(
        Effect.map((response) => Option.match(decodeRecordingList(response), {
          onNone: () => [],
          onSome: ({ recordings }) => recordings ?? [],
        })),
      ),
    },
    previewUrl: (port, expiresInSeconds) =>
      call(() => sandbox.getSignedPreviewUrl(port, expiresInSeconds)).pipe(Effect.map((preview) => preview.url)),
    refreshActivity: call(() => sandbox.refreshActivity()),
  };
}

function daytonaShell(sandbox: NativeDaytonaSandbox): NativeShell {
  const call = <A>(operation: () => PromiseLike<A>) => daytonaCall(sandbox.id, operation);
  return {
    // Daytona reports stdout as `result`, or under `artifacts` when `result` is empty.
    exec: (command, options = {}) =>
      call(() => sandbox.process.executeCommand(command, options.cwd, options.env, options.timeoutSeconds)).pipe(
        Effect.map((response) => {
          const stdout = response.result || response.artifacts?.stdout || "";
          return { exitCode: response.exitCode, stdout, output: stdout };
        }),
      ),
    writeFile: (path, contents) => call(() => sandbox.fs.uploadFile(Buffer.from(contents), path)),
    removeDirectory: (path) => call(() => sandbox.fs.deleteFile(path, true)),
  };
}

function daytonaHandle(sandbox: NativeDaytonaSandbox): SandboxHandle {
  return {
    provider: "daytona",
    id: sandbox.id,
    name: sandbox.name,
    snapshot: sandbox.snapshot,
    labels: sandbox.labels ?? {},
    desktop: daytonaDesktop(sandbox),
    nativeShell: daytonaShell(sandbox),
    attach: Effect.suspend(() => attachNativeSandbox("daytona", daytona(), sandbox.id)),
  };
}

/**
 * The Daytona API client for the configured key and URL, built on first use
 * so processes that never touch Daytona need no Daytona credentials.
 */
export class DaytonaClient extends Context.Service<DaytonaClient, Effect.Effect<Daytona, SandboxError>>()(
  "@autopr/agent/sandbox/DaytonaClient",
) {
  static readonly layer = Layer.effect(DaytonaClient, Effect.gen(function* () {
    const apiKey = yield* Config.option(Config.Redacted("DAYTONA_API_KEY"));
    const apiUrl = yield* Config.option(Config.String("DAYTONA_API_URL"));
    return yield* Effect.cached(Effect.try({
      try: () => new Daytona({
        apiKey: Option.getOrUndefined(Option.map(apiKey, Redacted.value)),
        apiUrl: Option.getOrUndefined(apiUrl),
      }),
      catch: (cause) => new SandboxError({ provider: "daytona", reason: daytonaReason(cause) }),
    }));
  }));
}

/**
 * Daytona sandboxes from the CUA snapshot, under the configured domain
 * allow-list. Concurrent starts of one sandbox share a call, and a started
 * sandbox is reused for a few seconds.
 */
export class DaytonaSandboxes extends Context.Service<DaytonaSandboxes, SandboxDriver & {
  /** Starts the sandbox like `start`, and returns Daytona's own SDK object for Daytona-only settings such as env and secrets. */
  startNative(target: SandboxTarget): Effect.Effect<NativeDaytonaSandbox, SandboxError>;
}>()(
  "@autopr/agent/sandbox/DaytonaSandboxes",
) {
  static readonly layerNoDeps = Layer.effect(DaytonaSandboxes, Effect.gen(function* () {
    const daytonaClient = yield* DaytonaClient;
    const withClient = <A>(sandboxId: string | undefined, operation: (client: Daytona) => PromiseLike<A>) =>
      Effect.flatMap(daytonaClient, (client) => daytonaCall(sandboxId, () => operation(client)));
    const snapshot = yield* Config.String("DAYTONA_SNAPSHOT").pipe(Config.withDefault(DEFAULT_DAYTONA_SNAPSHOT));
    // Daytona treats an empty allow-list as unset, which leaves outbound internet open.
    const domainAllowList = (yield* Config.String("DAYTONA_DOMAIN_ALLOW_LIST").pipe(Config.withDefault(""))).trim();

    const get = (sandboxId: string) => withClient(sandboxId, (client) => client.get(sandboxId));

    const ensureAutoArchiveInterval = (sandbox: NativeDaytonaSandbox) =>
      sandbox.autoArchiveInterval === SANDBOX_AUTO_ARCHIVE_INTERVAL_MINUTES
        ? Effect.void
        : daytonaCall(sandbox.id, () => sandbox.setAutoArchiveInterval(SANDBOX_AUTO_ARCHIVE_INTERVAL_MINUTES));

    const ensureNetworkPolicy = Effect.fnUntraced(function* (sandbox: NativeDaytonaSandbox) {
      if ((sandbox.domainAllowList?.trim() ?? "") === domainAllowList) return;
      if (sandbox.state && sandbox.state !== "started") {
        // A stopped sandbox can safely start with its existing, stricter policy so
        // the now-unrestricted default can be applied once Daytona accepts updates.
        if (!domainAllowList) return;
        return yield* new SandboxError({
          provider: "daytona",
          sandboxId: sandbox.id,
          reason: new SandboxRefused({
            message: "Refusing to start a sandbox whose network policy is missing or outdated. Recreate the sandbox to apply the configured domain allow-list before startup.",
          }),
        });
      }
      yield* daytonaCall(sandbox.id, () => sandbox.updateNetworkSettings({ domainAllowList }));
      sandbox.domainAllowList = domainAllowList;
    });

    /** Retries rate limits and in-progress state changes until the start deadline. */
    const startUncached = Effect.fnUntraced(function* (sandboxId: string) {
      const deadline = (yield* Clock.currentTimeMillis) + SANDBOX_START_TIMEOUT_SECONDS * 1_000;
      return yield* Effect.gen(function* () {
        const sandbox = yield* get(sandboxId);
        yield* ensureAutoArchiveInterval(sandbox);
        yield* ensureNetworkPolicy(sandbox);
        if (sandbox.state && sandbox.state !== "started") {
          const timeout = yield* secondsUntil(deadline);
          yield* daytonaCall(sandboxId, () => sandbox.start(timeout));
        }
        yield* ensureNetworkPolicy(sandbox);
        return { sandbox, handle: daytonaHandle(sandbox) };
      }).pipe(retryUntil(deadline, SANDBOX_START_POLL));
    });

    const started = yield* Cache.makeWith(startUncached, {
      capacity: STARTED_CACHE_CAPACITY,
      timeToLive: (exit) => Exit.isSuccess(exit) ? SANDBOX_LOOKUP_CACHE : Duration.zero,
    });

    /** Waits out a start in flight, then forgets the started sandbox. */
    const forgetStarted = (sandboxId: string) =>
      Cache.getOption(started, sandboxId).pipe(Effect.ignore, Effect.andThen(Cache.invalidate(started, sandboxId)));

    const create = Effect.fn("DaytonaSandboxes.create")(function* (options: { name?: string; labels?: Record<string, string> }) {
      const sandbox = yield* withClient(undefined, (client) => client.create({
        snapshot,
        name: options.name,
        labels: options.labels,
        autoStopInterval: SANDBOX_IDLE_MINUTES,
        autoArchiveInterval: SANDBOX_AUTO_ARCHIVE_INTERVAL_MINUTES,
        domainAllowList,
      }));
      if (sandbox.state && sandbox.state !== "started") {
        yield* daytonaCall(sandbox.id, () => sandbox.start(SANDBOX_START_TIMEOUT_SECONDS));
      }
      return daytonaHandle(sandbox);
    });

    const stop = Effect.fn("DaytonaSandboxes.stop")(function* ({ sandboxId }: SandboxTarget) {
      yield* Cache.getOption(started, sandboxId).pipe(Effect.ignore);
      const sandbox = yield* get(sandboxId);
      if (sandbox.state && sandbox.state !== "stopped" && sandbox.state !== "stopping") {
        yield* daytonaCall(sandboxId, () => sandbox.stop());
      }
    }, (effect, { sandboxId }) => Effect.ensuring(effect, Cache.invalidate(started, sandboxId)));

    const status = Effect.fn("DaytonaSandboxes.status")(function* ({ sandboxId }: SandboxTarget) {
      const { state } = yield* get(sandboxId);
      const rawState = Predicate.isString(state) ? state : undefined;
      return { status: normalizeStatus(rawState), rawState };
    });

    const inspect = Effect.fn("DaytonaSandboxes.inspect")(function* ({ sandboxId }: SandboxTarget) {
      const sandbox = yield* get(sandboxId);
      if (sandbox.state && normalizeStatus(sandbox.state) !== "started") {
        return yield* new SandboxError({
          provider: "daytona",
          sandboxId,
          reason: new SandboxRuntimeNotStartedError(sandbox.state),
        });
      }
      yield* ensureNetworkPolicy(sandbox);
      return daytonaHandle(sandbox);
    });

    const remove = Effect.fn("DaytonaSandboxes.delete")(function* ({ sandboxId }: SandboxTarget) {
      yield* forgetStarted(sandboxId);
      const deadline = (yield* Clock.currentTimeMillis) + SANDBOX_DELETE_TIMEOUT_SECONDS * 1_000;
      yield* Effect.gen(function* () {
        const sandbox = yield* get(sandboxId);
        const timeout = yield* secondsUntil(deadline);
        yield* withClient(sandboxId, (client) => client.delete(sandbox, timeout, true));
      }).pipe(
        retryUntil(deadline, SANDBOX_DELETE_POLL),
        Effect.catchReason("SandboxError", "SandboxNotFound", () => Effect.void),
      );
    });

    return DaytonaSandboxes.of({
      create,
      start: ({ sandboxId }) =>
        Cache.get(started, sandboxId).pipe(Effect.map(({ handle }) => handle), Effect.withSpan("DaytonaSandboxes.start")),
      startNative: ({ sandboxId }) =>
        Cache.get(started, sandboxId).pipe(Effect.map(({ sandbox }) => sandbox), Effect.withSpan("DaytonaSandboxes.startNative")),
      stop,
      status,
      inspect,
      delete: remove,
    });
  }));

  static readonly layer = this.layerNoDeps.pipe(Layer.provide(DaytonaClient.layer));
}
