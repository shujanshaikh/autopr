import { Effect } from "effect";

import { loadProjectInstructions } from "./project-instructions";
import type { SandboxSessionOptions } from "./sandbox/handle";
import { Sandboxes } from "./sandbox/sandboxes";
import { buildSandboxAgentSetupContext, buildSandboxAgentSystemPrompt } from "./system-prompt";

export interface AgentRunPrompt {
  modelId: string;
  modelProviderName: string;
  appendSystemPrompt: string;
  runContext: string;
}

export const makeAgentRun = Effect.fn("makeAgentRun")(function* (
  sandboxOptions: SandboxSessionOptions,
  toolNames: ReadonlyArray<string>,
  prompt: AgentRunPrompt,
) {
  const session = yield* Sandboxes.use((sandboxes) => sandboxes.session(sandboxOptions));
  const instructionFiles = yield* loadProjectInstructions(session);

  return {
    sandbox: {
      ...sandboxOptions,
      provider: session.provider,
      sandboxId: session.sandbox.id,
      workDir: session.workDir,
    } satisfies SandboxSessionOptions,
    instructions: buildSandboxAgentSystemPrompt({
      sandboxProvider: session.provider,
      modelId: prompt.modelId,
      modelProviderName: prompt.modelProviderName,
      selectedTools: [...toolNames],
      appendSystemPrompt: prompt.appendSystemPrompt,
    }),
    setupContext: buildSandboxAgentSetupContext({
      cwd: session.workDir,
      sandboxProvider: session.provider,
      sandboxId: session.sandbox.id,
      sandboxName: session.sandbox.name,
      snapshot: session.sandbox.snapshot,
      runContext: prompt.runContext,
      contextFiles: instructionFiles,
    }),
  };
});
