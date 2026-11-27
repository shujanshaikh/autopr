import { it } from "@effect/vitest";
import type { UIMessageChunk } from "ai";
import { Deferred, Effect, Exit, Fiber, Stream } from "effect";
import { describe, expect } from "vite-plus/test";

import { createAssistantUsageMetadata } from "#/lib/agent-usage";
import { finalizeAgentUIMessageStream } from "./agent-ui-stream";

const reply: UIMessageChunk[] = [
  { type: "text-start", id: "text-1" },
  { type: "text-delta", id: "text-1", delta: "Done." },
  { type: "text-end", id: "text-1" },
  { type: "finish" },
];

describe("agent UI stream finalization", () => {
  it.effect("keeps final metadata and one finish marker in the source stream", () => Effect.gen(function* () {
    const metadata = createAssistantUsageMetadata([], "gpt-test", 1, 2);
    const chunks = yield* Stream.runCollect(finalizeAgentUIMessageStream(
      Stream.fromIterable(reply),
      Effect.succeed(metadata),
      () => Effect.void,
    ));

    expect(chunks).toEqual([
      { type: "text-start", id: "text-1" },
      { type: "text-delta", id: "text-1", delta: "Done." },
      { type: "text-end", id: "text-1" },
      { type: "message-metadata", messageMetadata: metadata },
      { type: "finish" },
    ]);
  }));

  it.effect("streams the reply and metadata, but withholds finish until it is persisted", () => Effect.gen(function* () {
    const metadata = createAssistantUsageMetadata([], "gpt-test", 1, 2);
    const persisting = yield* Deferred.make<void>();
    const persisted = yield* Deferred.make<void>();
    const seen: UIMessageChunk[] = [];
    const fiber = yield* finalizeAgentUIMessageStream(
      Stream.fromIterable(reply),
      Effect.succeed(metadata),
      (saved) => Effect.gen(function* () {
        expect(saved).toBe(metadata);
        yield* Deferred.succeed(persisting, undefined);
        yield* Deferred.await(persisted);
      }),
    ).pipe(Stream.runForEach((chunk) => Effect.sync(() => seen.push(chunk))), Effect.forkChild);

    yield* Deferred.await(persisting);
    expect(seen.map((chunk) => chunk.type)).toEqual(["text-start", "text-delta", "text-end", "message-metadata"]);

    yield* Deferred.succeed(persisted, undefined);
    yield* Fiber.join(fiber);
    expect(seen.at(-1)).toEqual({ type: "finish" });
  }));

  it.effect("propagates persistence failures without announcing successful completion", () => Effect.gen(function* () {
    const error = new Error("Persistence unavailable");
    const seen: UIMessageChunk[] = [];
    const exit = yield* finalizeAgentUIMessageStream(
      Stream.fromIterable<UIMessageChunk>([{ type: "finish" }]),
      Effect.succeed(createAssistantUsageMetadata([], "gpt-test", 1, 2)),
      () => Effect.fail(error),
    ).pipe(Stream.runForEach((chunk) => Effect.sync(() => seen.push(chunk))), Effect.exit);

    expect(exit).toEqual(Exit.fail(error));
    expect(seen.some((chunk) => chunk.type === "finish")).toBe(false);
  }));
});
