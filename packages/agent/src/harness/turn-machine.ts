import { Effect, Option } from "effect";

import { type DriveMount, mountDrive } from "../drive";
import { loadDriveInstructions } from "../project-instructions";
import type { SandboxSession } from "../sandbox/handle";
import { sdkCall } from "../sandbox/sdk-attach";
import { shellQuote } from "../sandbox/shell";
import { discoverSkills } from "../skills";
import { snapshotTurn, type TurnSnapshot } from "../turn-snapshot";
import { runWorkspaceSetup } from "../workspace-setup";

export function harnessHomeCommand(workDir: string) {
  return [
    `cd ${shellQuote(workDir)} || exit 0`,
    `if [ -f AGENTS.md ]; then ln -sfn "$PWD/AGENTS.md" "$HOME/AGENTS.md"; else rm -f "$HOME/AGENTS.md"; fi`,
    `printf '@%s/AGENTS.md\\n@%s/CLAUDE.md\\n' "$PWD" "$PWD" > "$HOME/CLAUDE.md"`,
  ].join("\n");
}

const pointHarnessAtRepository = (session: SandboxSession) =>
  sdkCall(session.sandbox.id, () => session.sdk.run(harnessHomeCommand(session.workDir), { cwd: session.workDir, timeoutMs: 30_000 })).pipe(
    Effect.flatMap((result) => result.exitCode === 0
      ? Effect.void
      : Effect.logWarning("Could not point the harness at the repository's instructions", result.stderr)),
    Effect.catch((error) => Effect.logWarning("Could not point the harness at the repository's instructions", error)),
  );

export const prepareTurnMachine = Effect.fn("prepareTurnMachine")(function* <E>(
  session: SandboxSession,
  turn: TurnSnapshot,
  drive?: Effect.Effect<DriveMount, E>,
) {
  const mounted = drive
    ? yield* Effect.option(drive.pipe(
        Effect.flatMap((mount) => mountDrive(session, mount)),
        Effect.tapError((error) => Effect.logWarning("Could not mount Drive in the sandbox", error)),
      ))
    : Option.none();
  const mount = Option.getOrUndefined(mounted)?.mount;
  const [driveInstructions, skills, workspaceSetup] = yield* Effect.all([
    mount ? Effect.orElseSucceed(loadDriveInstructions(session, mount), () => []) : Effect.succeed([]),
    Effect.orElseSucceed(discoverSkills(session, mount?.root, mount?.pilotRole !== undefined), () => []),
    runWorkspaceSetup(session).pipe(Effect.tap(() => Effect.ignore(snapshotTurn(session, turn), { log: "Warn" }))),
    pointHarnessAtRepository(session),
  ], { concurrency: "unbounded" });
  return { drive: Option.getOrUndefined(mounted), driveInstructions, skills, workspaceSetup };
});

export type TurnMachine = Effect.Success<ReturnType<typeof prepareTurnMachine>>;
