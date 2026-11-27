import { Effect } from "effect";

import { loadProjectInstructions } from "./project-instructions";
import type { SandboxSessionOptions } from "./sandbox/handle";
import { keepSandboxAwake } from "./sandbox/keep-awake";
import { Sandboxes } from "./sandbox/sandboxes";
import { buildSandboxAgentSetupContext, buildSandboxAgentSystemPrompt } from "./system-prompt";
import { runWorkspaceSetup } from "./workspace-setup";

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
  onSandboxReady: Effect.Effect<void> = Effect.void,
) {
  const session = yield* Sandboxes.use((sandboxes) => sandboxes.session(sandboxOptions));
  yield* keepSandboxAwake(session.sandbox);
  yield* onSandboxReady;
  const [instructionFiles, workspaceSetup] = yield* Effect.all(
    [loadProjectInstructions(session), runWorkspaceSetup(session)],
    { concurrency: "unbounded" },
  );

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
      workspaceSetup,
    }),
  };
});
