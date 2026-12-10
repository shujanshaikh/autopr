import { Effect, Schema } from "effect";

import type { SandboxError } from "./sandbox/errors";
import { runSandboxCommand } from "./sandbox/execute";
import type { SandboxSession } from "./sandbox/handle";
import { Sandboxes } from "./sandbox/sandboxes";

const OUTPUT_BYTES = 4_000;

export class ForkError extends Schema.TaggedError<ForkError>()("ForkError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const onMachine = (step: string) => (error: SandboxError) =>
  new ForkError({ message: `${step}: ${error.message}`, cause: error });

const git = (session: SandboxSession, step: string, command: string) =>
  runSandboxCommand(session, command).pipe(
    Effect.mapError(onMachine(step)),
    Effect.flatMap((result) => result.exitCode === 0
      ? Effect.succeed(result.stdout ?? "")
      : Effect.fail(new ForkError({ message: `${step}: ${(result.output || result.stdout || "").trim().slice(-OUTPUT_BYTES)}` }))),
  );

const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);

const RESET_COMMAND = "set -e; git rev-parse HEAD; git reset -q --hard HEAD; git clean -fdq";

export const forkWorkspace = Effect.fn("forkWorkspace")(function* (parent: SandboxSession) {
  const sandboxes = yield* Sandboxes;
  const machine = yield* sandboxes.fork(parent.sandbox.id).pipe(Effect.mapError(onMachine("Could not fork the parent machine")));
  return yield* Effect.gen(function* () {
    const sdk = yield* machine.attach.pipe(Effect.mapError(onMachine("Could not connect to the forked machine")));
    const session: SandboxSession = { sandbox: machine, sdk, workDir: parent.workDir };
    const [head] = lines(yield* git(session, "Could not check out a clean workspace", RESET_COMMAND));
    if (!head) return yield* new ForkError({ message: "Could not read the workspace HEAD." });
    return { session, head };
  }).pipe(Effect.onError(() => sandboxes.delete(machine.id).pipe(Effect.ignore)));
});
