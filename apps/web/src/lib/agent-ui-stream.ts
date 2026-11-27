import type { UIMessageChunk } from "ai";
import { Effect, Stream } from "effect";

import type { AssistantUsageMetadata } from "#/lib/agent-usage";

/**
 * Keeps metadata and finish in the same ordered realtime stream as the model output.
 * A source finish is replaced so the terminal marker follows final metadata and
 * persistence. Readers may settle the run as soon as they receive that marker.
 * `metadata` runs once the source ends; a failure of it or of `persist` ends the
 * stream with that failure and no finish.
 */
export const finalizeAgentUIMessageStream = <E, R, EM, RM, EP, RP>(
  stream: Stream.Stream<UIMessageChunk, E, R>,
  metadata: Effect.Effect<AssistantUsageMetadata, EM, RM>,
  persist: (metadata: AssistantUsageMetadata) => Effect.Effect<void, EP, RP>,
): Stream.Stream<UIMessageChunk, E | EM | EP, R | RM | RP> =>
  stream.pipe(
    Stream.filter((chunk) => chunk.type !== "finish"),
    Stream.concat(Stream.unwrap(Effect.map(metadata, (messageMetadata) =>
      Stream.make<Array<UIMessageChunk>>({ type: "message-metadata", messageMetadata }).pipe(
        Stream.concat(Stream.drain(Stream.fromEffect(persist(messageMetadata)))),
        Stream.concat(Stream.make<Array<UIMessageChunk>>({ type: "finish" })),
      )))),
  );
