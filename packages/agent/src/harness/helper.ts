import { Clock, Effect, Schema } from "effect";

import type { SandboxSession } from "../sandbox/handle";
import { runHelperLoop, type HarnessModel, type LoopUsage } from "./loop";
import { harnessSystemPrompt } from "./system-prompt";
import { machineTools } from "./tools";

const MAX_REPLY_CHARS = 40_000;

export class HelperError extends Schema.TaggedError<HelperError>()("HelperError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export const runHelper = Effect.fn("runHelper")(function* (
  session: SandboxSession,
  options: {
    readonly model: HarnessModel;
    readonly access: "read" | "write";
    readonly rules: string;
    readonly prompt: string;
    readonly stopAt?: number | undefined;
    readonly onUsage?: ((usage: LoopUsage, durationMs: number) => void) | undefined;
  },
) {
  const started = yield* Clock.currentTimeMillis;
  const { model } = options;
  const tools = machineTools(session, options.access, model);
  const result = yield* Effect.tryPromise({
    try: (signal) => runHelperLoop({
      model,
      instructions: harnessSystemPrompt({ toolNames: Object.keys(tools), rules: options.rules, family: model.family, device: session.sandbox.device?.name }),
      messages: [{ role: "user", content: `Work in ${session.workDir}.\n\n${options.prompt}` }],
      tools,
      signal,
      stopAt: options.stopAt,
    }),
    catch: (cause) => new HelperError({ message: cause instanceof Error ? cause.message : String(cause), cause }),
  });
  options.onUsage?.(result.usage, (yield* Clock.currentTimeMillis) - started);
  const reply = result.text || (result.complete ? "The helper finished without a reply." : "The helper ran out of time before it replied.");
  return reply.length > MAX_REPLY_CHARS ? `[Earlier output left out.]\n${reply.slice(-MAX_REPLY_CHARS)}` : reply;
});
