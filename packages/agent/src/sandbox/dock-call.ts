import { DOCK_OFFLINE_AFTER_MS, type DockErrorCode, type DockOp, type DockOpName, type DockResult, splitChunks } from "@autopr/shared/dock";
import { SandboxError as SdkError } from "@opencoredev/sandbox-sdk";
import { Cause, Effect, Exit, Option, Schedule, Schema } from "effect";

import { type DockRelay, DockRelayError } from "./dock-link";

const DEFAULT_TIMEOUT_MS = 60_000;
const SEND_TIMEOUT = "30 seconds";
const CANCEL_TIMEOUT = "10 seconds";
export const RETRY = { times: 5, schedule: Schedule.exponential("250 millis") };

class CallLost extends Schema.TaggedError<CallLost>()("CallLost", { message: Schema.String }) {}

export interface DockTarget {
  readonly relay: DockRelay;
  readonly sandboxId: string;
  readonly name: string;
  readonly onLost: Option.Option<Effect.Effect<void>>;
}

export interface DockCallOptions {
  readonly input?: Uint8Array;
  readonly timeoutMs?: number;
  readonly onOutput?: (stream: "stdout" | "stderr" | undefined, data: Uint8Array) => void;
}

type SdkCode = ConstructorParameters<typeof SdkError>[1]["code"];

const SDK_CODES: Record<DockErrorCode, SdkCode> = {
  file_not_found: "file_not_found",
  not_a_worktree: "invalid_argument",
  failed: "provider",
  cancelled: "aborted",
  lost: "unavailable",
};

export const dockSdkError = (sandboxId: string, code: SdkCode, message: string, cause?: unknown) =>
  new SdkError(message, { code, provider: "dock", sandboxId, retryable: false, hint: "", cause });

export const callDock = Effect.fn("callDock")(function* <Name extends DockOpName>(
  target: DockTarget,
  op: Extract<DockOp, { op: Name }>,
  { input = new Uint8Array(), timeoutMs = DEFAULT_TIMEOUT_MS, onOutput }: DockCallOptions = {},
): Effect.fn.Return<DockResult<Name>, SdkError> {
  const { relay, sandboxId, name } = target;
  const failed = (code: SdkCode, message: string, cause?: unknown) => dockSdkError(sandboxId, code, message, cause);
  const unreachable = (error: DockRelayError) => failed("unavailable", `Could not reach ${name}: ${error.message}`, error);

  const callId = crypto.randomUUID();
  let ended = false;

  const follow: Effect.Effect<DockResult<Name>, SdkError | CallLost> = Effect.gen(function* (): Effect.fn.Return<DockResult<Name>, SdkError | CallLost> {
    let after = -1;
    for (;;) {
      const state = yield* relay.next({ callId, after }).pipe(Effect.retry(RETRY), Effect.mapError(unreachable));
      if (!state) return yield* new CallLost({ message: `${name} lost this command.` });
      for (const chunk of state.chunks) {
        after = chunk.seq;
        onOutput?.(chunk.stream, new Uint8Array(chunk.data));
      }
      if (state.more) continue;
      if (state.status === "done") {
        ended = true;
        if (state.error?.code === "lost") return yield* new CallLost({ message: state.error.message });
        if (state.error) return yield* Effect.fail(failed(SDK_CODES[state.error.code], state.error.message));
        return JSON.parse(state.result ?? "null") as DockResult<Name>;
      }
      if (!state.online) return yield* new CallLost({ message: `${name} is offline.` });
    }
  });

  const send = relay.send({ callId, sandboxId, op: JSON.stringify(op), input: splitChunks(input).map((chunk) => chunk.buffer), timeoutMs }).pipe(
    Effect.timeoutOrElse({ duration: SEND_TIMEOUT, orElse: () => Effect.fail(new DockRelayError({ message: "Sending the command took too long." })) }),
    Effect.retry({ ...RETRY, while: (error) => !error.code }),
    Effect.mapError((error) => error.code === "DEVICE_OFFLINE" || error.code === "DEVICE_NOT_FOUND"
      ? new CallLost({ message: `${name} is offline.` })
      : unreachable(error)),
  );

  return yield* Effect.andThen(send, follow).pipe(
    Effect.onError(() => ended
      ? Effect.void
      : relay.cancel({ callId }).pipe(Effect.retry(RETRY), Effect.timeout(CANCEL_TIMEOUT), Effect.ignore)),
    Effect.timeoutOrElse({
      duration: timeoutMs + DOCK_OFFLINE_AFTER_MS,
      orElse: () => Effect.fail(failed("timeout", `${name} did not finish the command in time.`)),
    }),
    Effect.catchIf((error) => error instanceof CallLost, ({ message }) => Option.match(target.onLost, {
      onNone: () => Effect.fail(failed("unavailable", message)),
      onSome: (notify) => Effect.andThen(notify, Effect.never),
    })),
  );
});

export const runDockCall = async <A>(sandboxId: string, call: Effect.Effect<A, SdkError>, signal?: AbortSignal): Promise<A> =>
  Exit.match(await Effect.runPromiseExit(call, { signal }), {
    onSuccess: (result) => result,
    onFailure: (cause) => {
      throw Cause.hasInterruptsOnly(cause) ? dockSdkError(sandboxId, "aborted", "The call was cancelled.") : Cause.squash(cause);
    },
  });
