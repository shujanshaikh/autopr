import "@tanstack/react-start/server-only";

import { APICallError, type LanguageModelMiddleware } from "ai";
import { Schema } from "effect";

import { CHATGPT_LIMIT_MESSAGE } from "#/lib/chatgpt-usage";

const limit = Schema.Struct({ code: Schema.Literal("subscription_sharing_usage_limit_exceeded") });
const isLimit = Schema.is(Schema.Union([
  limit,
  Schema.Struct({ error: limit }),
  Schema.Struct({ response: Schema.Struct({ error: limit }) }),
]));

export function handleChatGPTLimit(pause: () => Promise<void>): NonNullable<LanguageModelMiddleware["wrapStream"]> {
  async function stop(cause: unknown): Promise<never> {
    await pause();
    throw new Error(CHATGPT_LIMIT_MESSAGE, { cause });
  }

  return async ({ doStream }) => {
    try {
      const result = await doStream();
      return {
        ...result,
        stream: result.stream.pipeThrough(new TransformStream({
          async transform(part, controller) {
            if (part.type === "error" && isLimit(part.error)) return stop(part.error);
            controller.enqueue(part);
          },
        })),
      };
    } catch (error) {
      if (APICallError.isInstance(error) && isLimit(error.data)) return stop(error);
      throw error;
    }
  };
}
