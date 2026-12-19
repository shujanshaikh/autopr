import { isDeepStrictEqual } from "node:util";
import type { AssistantSaveResult } from "@autopr/shared/assistant-pieces";
import type { UIMessage } from "ai";
import { Effect, Predicate } from "effect";

type Parts = UIMessage["parts"];

export type ReplySlice = { pieces: string[]; parts: Parts };

type Stored = { pieces: string[]; prefix: Parts };

const NOTHING: Stored = { pieces: [], prefix: [] };

function snapshot<T>(value: T): T {
  if (!Predicate.isObjectOrArray(value)) return value;
  if (Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) return structuredClone(value);
  const copy: T = { ...value };
  for (const key in copy) copy[key] = snapshot(copy[key]);
  return copy;
}

const startsWith = (parts: Parts, prefix: Parts) =>
  prefix.length <= parts.length && prefix.every((part, index) =>
    isDeepStrictEqual(parts[index], part) || JSON.stringify(parts[index]) === JSON.stringify(part));

export function replySaves() {
  let stored = NOTHING;
  const attempt = <E, R>(
    parts: Parts,
    base: Stored,
    send: (slice: ReplySlice) => Effect.Effect<AssistantSaveResult, E, R>,
  ) => send({ pieces: base.pieces, parts }).pipe(
    Effect.tap((result) => Effect.sync(() => {
      if (result.status === "saved") {
        stored = { pieces: result.pieces, prefix: base.prefix.concat(parts.slice(0, result.flushed)) };
      }
    })),
  );

  return <E, R>(parts: Parts, send: (slice: ReplySlice) => Effect.Effect<AssistantSaveResult, E, R>) =>
    Effect.suspend(() => {
      const base = startsWith(parts, stored.prefix) ? stored : NOTHING;
      const tail = parts.slice(base.prefix.length).map(snapshot);
      stored = NOTHING;
      return attempt(tail, base, send).pipe(
        Effect.flatMap((result) =>
          result.status === "conflict" && base !== NOTHING ? attempt(base.prefix.concat(tail), NOTHING, send) : Effect.succeed(result)),
      );
    });
}
