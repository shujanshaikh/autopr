import type { AssistantSaveResult } from "@autopr/shared/assistant-pieces";
import type { UIMessage } from "ai";
import { Effect } from "effect";

type Parts = UIMessage["parts"];

export type ReplySlice = { pieces: string[]; parts: Parts };

type Stored = { pieces: string[]; prefix: readonly string[] };

const NOTHING: Stored = { pieces: [], prefix: [] };

const startsWith = (parts: readonly string[], prefix: readonly string[]) =>
  prefix.length <= parts.length && prefix.every((part, index) => parts[index] === part);

export function replySaves() {
  let stored = NOTHING;
  const attempt = <E, R>(
    encoded: readonly string[],
    parts: Parts,
    base: Stored,
    send: (slice: ReplySlice) => Effect.Effect<AssistantSaveResult, E, R>,
  ) => send({ pieces: base.pieces, parts: parts.slice(base.prefix.length) }).pipe(
    Effect.tap((result) => Effect.sync(() => {
      if (result.status === "saved") {
        stored = { pieces: result.pieces, prefix: encoded.slice(0, base.prefix.length + result.flushed) };
      }
    })),
  );

  return <E, R>(parts: Parts, send: (slice: ReplySlice) => Effect.Effect<AssistantSaveResult, E, R>) =>
    Effect.suspend(() => {
      const snapshot = [...parts];
      const encoded = snapshot.map((part) => JSON.stringify(part));
      const base = startsWith(encoded, stored.prefix) ? stored : NOTHING;
      stored = NOTHING;
      return attempt(encoded, snapshot, base, send).pipe(
        Effect.flatMap((result) =>
          result.status === "conflict" && base !== NOTHING ? attempt(encoded, snapshot, NOTHING, send) : Effect.succeed(result)),
      );
    });
}
