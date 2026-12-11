import { api } from "@autopr/backend/convex/_generated/api";
import { DOCK_HEARTBEAT_MS, DOCK_PLATFORMS, DOCK_PROTOCOL, type DockMachine } from "@autopr/shared/dock";
import { Array, Duration, Effect, FiberMap, Option, Redacted, Schedule, Stream } from "effect";
import { SecureRandom } from "effect/crypto";

import { type CallRelay, handleCall } from "./calls";
import { UserError } from "./errors";
import { Git } from "./git";
import { Host } from "./host";
import { DockPaths } from "./paths";
import { Processes } from "./processes";
import { Relay, type RelayError } from "./relay";
import { VERSION } from "./site";

const GOODBYE_TIMEOUT = "3 seconds";
const SEND_AGAIN = { times: 3, schedule: Schedule.exponential("250 millis"), while: (error: RelayError) => !error.code };
const RETRY = Schedule.exponential("1 second").pipe(
  Schedule.jittered,
  Schedule.modifyDelay(({ duration }) => Effect.succeed(Duration.min(duration, Duration.minutes(1)))),
);

export const thisMachine = Effect.gen(function* () {
  const { arch, hostname, platform: name } = yield* Host;
  const platform = Array.findFirst(DOCK_PLATFORMS, (candidate) => candidate === name);
  if (Option.isNone(platform)) return yield* new UserError({ message: `Autopr does not run on ${name}. Use macOS, Linux or Windows.` });
  return { hostname, platform: platform.value, arch } satisfies DockMachine;
});

export type SessionEnd = "unpaired" | "outdated" | "replaced";

export interface SessionOptions<E, R> {
  readonly token: Redacted.Redacted;
  readonly folders: readonly string[];
  readonly onReady: (device: { readonly name: string; readonly accountLabel: string }) => Effect.Effect<void, E, R>;
}

export const runSession = Effect.fn("runSession")(function* <E, R>({ token, folders, onReady }: SessionOptions<E, R>) {
  const relay = yield* Relay;
  const git = yield* Git;
  const processes = yield* Processes;
  const { fromNative, worktrees } = yield* DockPaths;
  const random = yield* SecureRandom.SecureRandom;
  const session = { token: Redacted.value(token), sessionId: yield* random.uuidV4() };
  const repositories = yield* git.linkedRepositories(folders);
  const greeting = yield* relay.mutation(api.dock.hello, {
    ...session,
    protocol: DOCK_PROTOCOL,
    version: VERSION,
    machine: yield* thisMachine,
    worktreesDir: fromNative(worktrees),
    folders: folders.map((folder) => fromNative(folder)),
    repositories: repositories.map(({ fullName, path }) => ({ fullName, path: fromNative(path) })),
  });
  if (greeting.status !== "ready") return greeting.status;

  yield* Effect.addFinalizer(() => processes.stop());
  const calls = yield* FiberMap.make<string>();
  const callRelay: CallRelay = {
    claim: (callId) => relay.mutation(api.dock.claim, { ...session, callId }).pipe(Effect.retry(SEND_AGAIN)),
    emit: (callId, chunks) => relay.mutation(api.dock.emit, { ...session, callId, chunks }).pipe(Effect.retry(SEND_AGAIN)),
    finish: (callId, finished) => relay.mutation(api.dock.finish, { ...session, callId, ...finished }).pipe(Effect.retry(SEND_AGAIN)),
  };
  const serve = (callId: string) => handleCall(callRelay, callId, folders).pipe(
    Effect.timed,
    Effect.flatMap(([took, handled]) => Option.match(handled, {
      onNone: () => Effect.void,
      onSome: ({ op, failure }) => Effect.logDebug(`${op} took ${Duration.format(took)}${failure ? `: ${failure}` : ""}`),
    })),
    Effect.catchCause((cause) => Effect.logDebug("A request failed", cause)),
  );

  const follow = relay.updates(api.dock.inbox, session).pipe(
    Stream.retry(RETRY),
    Stream.mapEffect(Effect.fnUntraced(function* (inbox) {
      if (inbox.status === "ended") return Option.some<SessionEnd>(inbox.revoked ? "unpaired" : "replaced");
      yield* Effect.forEach(inbox.cancelled, (callId) => Effect.forkScoped(FiberMap.remove(calls, callId)), { discard: true });
      yield* Effect.forEach(inbox.open, (callId) => FiberMap.run(calls, callId, serve(callId), { onlyIfMissing: true }), { discard: true });
      return Option.none<SessionEnd>();
    })),
    Stream.filter(Option.isSome),
    Stream.runHead,
  );
  return yield* Effect.gen(function* () {
    yield* onReady(greeting);
    yield* relay.mutation(api.dock.heartbeat, session).pipe(
      Effect.catch((error) => Effect.logDebug("A heartbeat failed", error.message)),
      Effect.repeat(Schedule.spaced(DOCK_HEARTBEAT_MS)),
      Effect.forkScoped,
    );
    const ended = yield* follow;
    return Option.getOrElse(Option.flatten(ended), (): SessionEnd => "replaced");
  }).pipe(
    Effect.onError(() => Effect.all([
      relay.mutation(api.dock.goodbye, session).pipe(Effect.timeout(GOODBYE_TIMEOUT), Effect.ignore),
      Effect.andThen(FiberMap.clear(calls), processes.stop()),
    ], { concurrency: "unbounded", discard: true })),
  );
}, Effect.scoped);
