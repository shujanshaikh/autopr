import { Effect, Option } from "effect";

import { attachDrive, type DriveMount, mountDrive } from "../drive";
import { loadDriveInstructions, loadProjectInstructions } from "../project-instructions";
import type { SandboxSession } from "../sandbox/handle";
import { discoverSkills } from "../skills";
import { snapshotTurn, type TurnSnapshot } from "../turn-snapshot";
import { runWorkspaceSetup } from "../workspace-setup";

export const prepareTurnMachine = Effect.fn("prepareTurnMachine")(function* <E>(
  session: SandboxSession,
  turn: TurnSnapshot | "resumed",
  drive?: Effect.Effect<DriveMount, E>,
) {
  const mounted = drive
    ? yield* Effect.option(drive.pipe(
        Effect.flatMap((mount) => turn === "resumed" ? attachDrive(session, mount) : mountDrive(session, mount)),
        Effect.tapError((error) => Effect.logWarning("Could not mount Drive in the sandbox", error)),
      ))
    : Option.none();
  const mount = Option.getOrUndefined(mounted)?.mount;
  const [projectInstructions, driveInstructions, skills, workspaceSetup] = yield* Effect.all([
    Effect.orElseSucceed(loadProjectInstructions(session), () => []),
    mount ? Effect.orElseSucceed(loadDriveInstructions(session, mount), () => []) : Effect.succeed([]),
    Effect.orElseSucceed(discoverSkills(session, mount?.root, mount?.pilotRole !== undefined), () => []),
    (session.local ? Effect.succeed({ status: "none" as const }) : runWorkspaceSetup(session)).pipe(Effect.tap(() => turn === "resumed" ? Effect.void : Effect.ignore(snapshotTurn(session, turn), { log: "Warn" }))),
  ], { concurrency: "unbounded" });
  return { drive: Option.getOrUndefined(mounted), projectInstructions, driveInstructions, skills, workspaceSetup };
});

export type TurnMachine = Effect.Success<ReturnType<typeof prepareTurnMachine>>;
