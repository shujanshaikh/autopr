import { Effect, Fiber, Option } from "effect";

import { type DriveMount, mountDrive } from "./drive";
import { loadDriveInstructions, loadProjectInstructions } from "./project-instructions";
import type { SandboxSessionOptions } from "./sandbox/handle";
import { keepSandboxAwake } from "./sandbox/keep-awake";
import { Sandboxes } from "./sandbox/sandboxes";
import { discoverSkills } from "./skills";
import { buildSandboxAgentSetupContext, buildSandboxAgentSystemPrompt } from "./system-prompt";
import { snapshotTurn, type TurnSnapshot } from "./turn-snapshot";
import { runWorkspaceSetup } from "./workspace-setup";

export interface AgentRunPrompt {
  modelId: string;
  modelProviderName: string;
  appendSystemPrompt: string;
  runContext: string;
  turn?: TurnSnapshot;
}

export const makeAgentRun = Effect.fn("makeAgentRun")(function* <E>(
  sandboxOptions: SandboxSessionOptions,
  toolNames: ReadonlyArray<string>,
  prompt: AgentRunPrompt,
  onSandboxReady: Effect.Effect<void> = Effect.void,
  drive?: Effect.Effect<DriveMount, E>,
) {
  const [session, driveMount] = yield* Effect.all([
    Sandboxes.use((sandboxes) => sandboxes.session(sandboxOptions)),
    drive ? Effect.option(drive.pipe(Effect.tapError((error) => Effect.logWarning("Could not load Drive", error)))) : Effect.succeedNone,
  ], { concurrency: "unbounded" });
  yield* keepSandboxAwake(session.sandbox);
  const markedReady = yield* Effect.forkChild(onSandboxReady, { startImmediately: true });
  const mountedDrive = yield* Option.match(driveMount, {
    onNone: () => Effect.succeedNone,
    onSome: (mount) => Effect.option(mountDrive(session, mount).pipe(
      Effect.tapError((error) => Effect.logWarning("Could not mount Drive in the sandbox", error)),
    )),
  });
  const [instructionFiles, driveInstructionFiles, skills, workspaceSetup] = yield* Effect.all(
    [
      loadProjectInstructions(session),
      Option.match(mountedDrive, {
        onNone: () => Effect.succeed([]),
        onSome: ({ mount }) => Effect.orElseSucceed(loadDriveInstructions(session, mount), () => []),
      }),
      Effect.orElseSucceed(discoverSkills(
        session,
        Option.getOrUndefined(mountedDrive)?.mount.root,
        Option.getOrUndefined(mountedDrive)?.mount.pilotRole !== undefined,
      ), () => []),
      runWorkspaceSetup(session).pipe(Effect.tap(() => prompt.turn
        ? Effect.ignore(snapshotTurn(session, prompt.turn), { log: "Warn" })
        : Effect.void)),
    ],
    { concurrency: "unbounded" },
  );
  yield* Fiber.join(markedReady);

  return {
    sandbox: {
      ...sandboxOptions,
      sandboxId: session.sandbox.id,
      workDir: session.workDir,
    } satisfies SandboxSessionOptions,
    skills,
    drive: Option.getOrUndefined(mountedDrive),
    instructions: buildSandboxAgentSystemPrompt({
      modelId: prompt.modelId,
      modelProviderName: prompt.modelProviderName,
      selectedTools: [...toolNames],
      appendSystemPrompt: prompt.appendSystemPrompt,
    }),
    setupContext: buildSandboxAgentSetupContext({
      cwd: session.workDir,
      sandboxId: session.sandbox.id,
      sandboxName: session.sandbox.name,
      runContext: prompt.runContext,
      contextFiles: [...driveInstructionFiles, ...instructionFiles],
      workspaceSetup,
      skills,
      drive: Option.match(mountedDrive, {
        onNone: () => undefined,
        onSome: ({ mount }) => ({
          root: mount.root,
          usedBytes: mount.usedBytes,
          quotaBytes: mount.quotaBytes,
          pilot: mount.pilotRole !== undefined,
        }),
      }),
    }),
  };
});
