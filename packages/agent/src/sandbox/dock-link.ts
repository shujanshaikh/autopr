import type { DockError } from "@autopr/shared/dock";
import { Context, Effect, Option, Schema } from "effect";

const FIRST_POLL_MS = 40;
const MAX_POLL_MS = 1_000;

export interface DockConnection {
  readonly name: string;
  readonly online: boolean;
  readonly home: string;
}

export interface DockOutput {
  readonly seq: number;
  readonly stream?: "stdout" | "stderr" | undefined;
  readonly data: ArrayBuffer;
}

export interface DockCallState {
  readonly status: "open" | "running" | "done";
  readonly online: boolean;
  readonly chunks: readonly DockOutput[];
  readonly more: boolean;
  readonly result?: string | undefined;
  readonly error?: DockError | undefined;
}

export class DockRelayError extends Schema.TaggedError<DockRelayError>()("DockRelayError", {
  message: Schema.String,
  code: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface DockRelay {
  readonly connection: (call: { sandboxId: string }) => Effect.Effect<DockConnection | null, DockRelayError>;
  readonly send: (call: { callId: string; sandboxId: string; op: string; input: ArrayBuffer[]; timeoutMs: number }) => Effect.Effect<unknown, DockRelayError>;
  readonly next: (call: { callId: string; after: number }) => Effect.Effect<DockCallState | null, DockRelayError>;
  readonly cancel: (call: { callId: string }) => Effect.Effect<unknown, DockRelayError>;
}

export const hasNews = (state: DockCallState | null) =>
  !state || !state.online || state.status === "done" || state.chunks.length > 0;

export const pollNext = (read: DockRelay["next"]): DockRelay["next"] => Effect.fnUntraced(function* (call) {
  for (let delay = FIRST_POLL_MS; ; delay = Math.min(MAX_POLL_MS, Math.ceil(delay * 1.4))) {
    yield* Effect.sleep(delay);
    const state = yield* read(call);
    if (hasNews(state)) return state;
  }
});

export const DockLink = Context.Reference<Option.Option<DockRelay>>(
  "@autopr/agent/sandbox/DockLink",
  { defaultValue: Option.none },
);

export const DeviceLost = Context.Reference<Option.Option<Effect.Effect<void>>>(
  "@autopr/agent/sandbox/DeviceLost",
  { defaultValue: Option.none },
);
