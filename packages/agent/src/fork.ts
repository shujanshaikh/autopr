import { Effect, Schema, Semaphore } from "effect";

import { FORGET_AUTOPR_MCP_COMMAND } from "./harness/turn-machine";
import type { SandboxError } from "./sandbox/errors";
import { runSandboxCommand } from "./sandbox/execute";
import type { SandboxSession } from "./sandbox/handle";
import { Sandboxes } from "./sandbox/sandboxes";
import { sdkCall } from "./sandbox/sdk-attach";
import { shellQuote } from "./sandbox/shell";

const APPLY_OUTPUT_BYTES = 4_000;

export class ForkError extends Schema.TaggedError<ForkError>()("ForkError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export type ForkChanges =
  | { readonly status: "applied"; readonly files: ReadonlyArray<string> }
  | { readonly status: "conflict"; readonly files: ReadonlyArray<string>; readonly patch: string; readonly output: string };

const onMachine = (step: string) => (error: SandboxError) =>
  new ForkError({ message: `${step}: ${error.message}`, cause: error });

const git = (session: SandboxSession, step: string, command: string) =>
  runSandboxCommand(session, command).pipe(
    Effect.mapError(onMachine(step)),
    Effect.flatMap((result) => result.exitCode === 0
      ? Effect.succeed(result.stdout ?? "")
      : Effect.fail(new ForkError({ message: `${step}: ${(result.output || result.stdout || "").trim().slice(-APPLY_OUTPUT_BYTES)}` }))),
  );

const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);

const RESET_COMMAND = `set -e; git rev-parse HEAD; git reset -q --hard HEAD; git clean -fdq; ${FORGET_AUTOPR_MCP_COMMAND}`;

const diffCommand = (head: string, patch: string) =>
  `set -e; git add -A; git diff --cached --binary ${shellQuote(head)} > ${shellQuote(patch)}; git diff --cached --name-only ${shellQuote(head)}`;

const applyCommand = (patch: string) => [
  `patch=${shellQuote(patch)}`,
  `if git apply --whitespace=nowarn "$patch" 2>/dev/null; then rm -f "$patch"; exit 0; fi`,
  `index="$patch.index"`,
  `cp "$(git rev-parse --git-path index)" "$index" && GIT_INDEX_FILE="$index" git add -A && GIT_INDEX_FILE="$index" git apply --3way --whitespace=nowarn "$patch"`,
  "code=$?",
  `rm -f "$index"`,
  `if [ "$code" -eq 0 ]; then rm -f "$patch"; fi`,
  "exit $code",
].join("\n");

export const forkWorkspace = Effect.fn("forkWorkspace")(function* (parent: SandboxSession, env?: Record<string, string>) {
  const sandboxes = yield* Sandboxes;
  const machine = yield* sandboxes.fork(parent.sandbox.id, env).pipe(Effect.mapError(onMachine("Could not fork the parent machine")));
  return yield* Effect.gen(function* () {
    const sdk = yield* machine.attach.pipe(Effect.mapError(onMachine("Could not connect to the sub-agent machine")));
    const session: SandboxSession = { sandbox: machine, sdk, workDir: parent.workDir };
    const [head] = lines(yield* git(session, "Could not check out a clean workspace", RESET_COMMAND));
    if (!head) return yield* new ForkError({ message: "Could not read the workspace HEAD." });
    return { session, head };
  }).pipe(Effect.onError(() => sandboxes.delete(machine.id).pipe(Effect.ignore)));
});

export const applyForkChanges = Effect.fn("applyForkChanges")(function* (
  parent: SandboxSession,
  fork: SandboxSession,
  head: string,
  applyPatches: Semaphore.Semaphore,
) {
  const patch = `/tmp/autopr-sub-agent-${fork.sandbox.id}.patch`;
  const files = lines(yield* git(fork, "Could not collect the sub-agent's changes", diffCommand(head, patch)));
  if (files.length === 0) return { status: "applied", files } satisfies ForkChanges;

  const bytes = yield* sdkCall(fork.sandbox.id, () => fork.sdk.files.read(patch, { as: "bytes" })).pipe(
    Effect.mapError(onMachine("Could not read the sub-agent's patch")),
  );
  yield* sdkCall(parent.sandbox.id, () => parent.sdk.files.write(patch, bytes)).pipe(
    Effect.mapError(onMachine("Could not copy the sub-agent's patch")),
  );
  const applied = yield* runSandboxCommand(parent, applyCommand(patch)).pipe(
    Effect.mapError(onMachine("Could not apply the sub-agent's patch")),
    applyPatches.withPermits(1),
  );
  const changes: ForkChanges = applied.exitCode === 0
    ? { status: "applied", files }
    : { status: "conflict", files, patch, output: (applied.output || applied.stdout || "").trim().slice(-APPLY_OUTPUT_BYTES) };
  return changes;
});

export function describeChanges(changes: ForkChanges | undefined) {
  if (!changes) return undefined;
  if (changes.status === "conflict") {
    return [
      `The sub-agent's changes did not apply cleanly to your workspace. Files: ${changes.files.join(", ")}.`,
      `Resolve any conflict markers git left, or redo the change. The full patch is at ${changes.patch}.`,
      changes.output,
    ].filter(Boolean).join("\n");
  }
  return changes.files.length === 0
    ? "The sub-agent made no file changes."
    : `Applied the sub-agent's changes to your workspace: ${changes.files.join(", ")}.`;
}
