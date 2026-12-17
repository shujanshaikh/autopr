import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import { storedAgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { generateText, streamText } from "ai";
import { Effect, Option, Schema } from "effect";

import { utilityModel } from "#/lib/agent-model-server";
import { ConvexServer } from "#/lib/convex-server";

export class TextGenerationError extends Schema.TaggedError<TextGenerationError>()("TextGenerationError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const GENERATION_TIMEOUT = "2 minutes";

export const generateHarnessText = Effect.fn("generateHarnessText")(function* (options: { threadId: string; prompt: string }) {
  const thread = yield* ConvexServer.use((convex) => convex.query(api.threads.get, { threadId: options.threadId }));
  if (!thread) return yield* new TextGenerationError({ message: "The thread is gone." });
  const model = yield* utilityModel(thread.authorId, storedAgentProvider(thread.agentProvider));
  if (Option.isNone(model)) return yield* new TextGenerationError({ message: "No model is available for the thread's owner." });
  const { model: languageModel, providerOptions } = model.value;
  const text = yield* Effect.tryPromise(async (signal) => {
    const request = { model: languageModel, prompt: options.prompt, abortSignal: signal, ...(providerOptions ? { providerOptions } : {}) };
    const result = model.value.stream ? await streamText(request).text : (await generateText(request)).text;
    return result.trim();
  }).pipe(Effect.timeout(GENERATION_TIMEOUT));
  if (!text) return yield* new TextGenerationError({ message: "The model returned no text." });
  return text;
}, Effect.mapError((error) => error instanceof TextGenerationError
  ? error
  : new TextGenerationError({ message: error instanceof Error ? error.message : String(error), cause: error })));
