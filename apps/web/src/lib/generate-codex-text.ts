import { streamText } from "ai";
import { Effect, Schema } from "effect";

export class TextGenerationError extends Schema.TaggedError<TextGenerationError>()("TextGenerationError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export const generateCodexText = Effect.fn("generateCodexText")(function* (
  options: Parameters<typeof streamText>[0],
) {
  let streamError: unknown;
  const failed = (cause: unknown) =>
    new TextGenerationError({ message: cause instanceof Error ? cause.message : String(cause), cause });
  const text = yield* Effect.tryPromise({
    try: async (abortSignal) => (await streamText({
      ...options,
      abortSignal,
      onError: ({ error }) => {
        streamError = error;
      },
    }).text).trim(),
    catch: (cause) => failed(streamError ?? cause),
  });
  if (text) return text;
  return yield* (streamError === undefined
    ? new TextGenerationError({ message: "Codex returned no generated metadata." })
    : failed(streamError));
});
