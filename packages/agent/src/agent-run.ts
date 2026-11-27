import { Duration, Effect, Schedule } from "effect";

import { loadProjectInstructions } from "./project-instructions";
import type { SandboxHandle, SandboxSessionOptions } from "./sandbox/handle";
import { Sandboxes } from "./sandbox/sandboxes";
import { buildSandboxAgentSetupContext, buildSandboxAgentSystemPrompt } from "./system-prompt";
import { runWorkspaceSetup } from "./workspace-setup";

const SANDBOX_KEEP_AWAKE_INTERVAL = Duration.seconds(30);
const SANDBOX_KEEP_AWAKE_DEADLINE = Duration.seconds(10);

const keepAwake = (sandbox: SandboxHandle) =>
  sandbox.keepAlive.pipe(
    Effect.timeout(SANDBOX_KEEP_AWAKE_DEADLINE),
    Effect.catch((error) => Effect.logWarning("Could not keep the sandbox awake", error)),
    Effect.repeat(Schedule.spaced(SANDBOX_KEEP_AWAKE_INTERVAL)),
    Effect.forkScoped,
  );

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
  yield* keepAwake(session.sandbox);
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
