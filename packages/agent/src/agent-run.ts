import type { ToolSet } from "ai";

import { loadProjectInstructions } from "./project-instructions";
import { getSandboxContext, type SandboxSessionOptions } from "./sandbox";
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
 * Resolves the sandbox once, then builds the system prompt for `tools` and the
 * setup message that opens the run (see withSandboxAgentSetupContext).
 * `sandbox` names the resolved sandbox, for tools built later in the run.
 */
export async function prepareAgentRun(sandboxOptions: SandboxSessionOptions, tools: ToolSet, prompt: AgentRunPrompt) {
  const context = await getSandboxContext(sandboxOptions);
  const instructionFiles = await loadProjectInstructions(context);

  return {
    sandbox: {
      ...sandboxOptions,
      provider: context.provider,
      sandboxId: context.sandbox.id,
      workDir: context.workDir,
    } satisfies SandboxSessionOptions,
    instructions: buildSandboxAgentSystemPrompt({
      sandboxProvider: context.provider,
      modelId: prompt.modelId,
      modelProviderName: prompt.modelProviderName,
      selectedTools: Object.keys(tools),
      appendSystemPrompt: prompt.appendSystemPrompt,
    }),
    setupContext: buildSandboxAgentSetupContext({
      cwd: context.workDir,
      sandboxProvider: context.provider,
      sandboxId: context.sandbox.id,
      sandboxName: context.sandbox.runtime.name,
      snapshot: context.sandbox.runtime.snapshot,
      runContext: prompt.runContext,
      contextFiles: instructionFiles,
    }),
  };
}
