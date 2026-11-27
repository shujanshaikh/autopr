import { streamText } from "ai";
import { Effect, Schema } from "effect";

/** A one-shot generation failed or produced no text. `cause` is the upstream error, which keeps its status code. */
export class TextGenerationError extends Schema.TaggedError<TextGenerationError>()("TextGenerationError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * Runs a one-shot generation and returns its trimmed text. Interrupting it
 * aborts the request.
 *
 * The ChatGPT-backed Codex responses endpoint only accepts streaming requests,
 * so a non-streaming `generateText` call is rejected with `400 Bad Request`.
 * Streaming and collecting the text keeps the upstream failure (and its status
 * code) intact for callers that map it onto an HTTP response.
 */
export const generateCodexText = Effect.fn("generateCodexText")(function* (
  /** Its `abortSignal` and `onError` are replaced: interruption aborts, and stream errors fail the effect. */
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
