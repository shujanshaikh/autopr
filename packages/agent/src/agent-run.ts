import { Effect } from "effect";

import { loadProjectInstructions } from "./project-instructions";
import type { SandboxSessionOptions } from "./sandbox/handle";
import { Sandboxes } from "./sandbox/sandboxes";
import { buildSandboxAgentSetupContext, buildSandboxAgentSystemPrompt } from "./system-prompt";

export interface AgentRunPrompt {
  modelId: string;
  modelProviderName: string;
  /** Stable instructions appended to the system prompt. */
  appendSystemPrompt: string;
  /** Per-run facts (repository, branch, IDs) placed in the setup context, not the system prompt. */
  runContext: string;
}

/**
 * Resolves the sandbox once, then builds the system prompt for the run's
 * tools and the setup message that opens the run (see withSandboxAgentSetupContext).
 * `sandbox` names the resolved sandbox, for tools built later in the run.
 */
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
