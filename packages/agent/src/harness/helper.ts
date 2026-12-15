import { Effect } from "effect";

import type { SandboxSession } from "../sandbox/handle";
import { wellFormed } from "./compaction";
import { buildConversation } from "./conversation";
import { startAgentLoop } from "./loop";
import type { HarnessModel } from "./model";
import { harnessSystemPrompt } from "./system-prompt";
import { machineTools } from "./tools";

const MAX_REPLY_CHARS = 40_000;
const MAX_STEPS = 100;

export const runHelper = Effect.fn("runHelper")(function* (
  session: SandboxSession,
  options: {
    readonly model: HarnessModel;
    readonly access: "read" | "write";
    readonly rules: string;
    readonly prompt: string;
    readonly stopAt?: number | undefined;
  },
) {
  const { model, prompt, rules, stopAt } = options;
  const tools = yield* machineTools(session, options.access, model);
  const loop = yield* startAgentLoop({
    model,
    instructions: harnessSystemPrompt({ toolNames: Object.keys(tools), rules, family: model.family }),
    conversation: buildConversation({ history: [], request: { text: `Work in ${session.workDir}.\n\n${prompt}` }, partial: [] }),
    tools,
    stopAt,
    maxSteps: MAX_STEPS,
  });
  const { status, reply } = yield* loop.end.pipe(
    Effect.catchTag("StepLimitReached", ({ reply }) => Effect.succeed({ status: "out-of-steps" as const, reply })),
  );
  const said = reply || (status === "finished" ? "The helper finished without a reply." : "The helper ran out of time before it replied.");
  return said.length > MAX_REPLY_CHARS ? `[Earlier output left out.]\n${wellFormed(said.slice(-MAX_REPLY_CHARS))}` : said;
}, Effect.scoped);
