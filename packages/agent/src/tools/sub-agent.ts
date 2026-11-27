import { tool } from "ai";
import { Effect, Option, Schema, Semaphore } from "effect";

import type { AgentToolName } from "@autopr/shared/agent-contract";
import { TrimmedText } from "../internal/schema";
import type { SandboxError } from "../sandbox/errors";
import { runSandboxCommand } from "../sandbox/execute";
import type { SandboxSession } from "../sandbox/handle";
import { Sandboxes } from "../sandbox/sandboxes";
import { sdkCall } from "../sandbox/sdk-attach";
import { shellQuote } from "../sandbox/shell";
import { toTextModelOutput, truncateToolOutput } from "./format";

const MAX_CONCURRENT_SUB_AGENTS = 4;
const APPLY_OUTPUT_BYTES = 4_000;

export const READ_SUB_AGENT_TOOLS = ["run", "read_file", "start_process", "process_logs", "stop_process"] satisfies AgentToolName[];

export const SubAgentInput = Schema.Struct({
  description: TrimmedText(1, 120, "A short, specific label for the delegated task."),
  prompt: TrimmedText(
    1,
    50_000,
    "A self-contained task prompt. Include the relevant context, expected result, and an explicit non-overlapping file scope when edits are allowed.",
  ),
  access: Schema.Literals(["read", "write"]).annotate({
    description: "read (default): inspect your workspace without editing files. write: make changes on a separate machine; they are applied to your workspace when it finishes.",
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed("read"))),
});
export type SubAgentInput = typeof SubAgentInput.Type;

export const subAgentInputSchema = Schema.toStandardSchemaV1(Schema.toStandardJSONSchemaV1(SubAgentInput));

export class SubAgentError extends Schema.TaggedError<SubAgentError>()("SubAgentError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export type SubAgentChanges =
  | { readonly status: "applied"; readonly files: ReadonlyArray<string> }
  | { readonly status: "conflict"; readonly files: ReadonlyArray<string>; readonly patch: string; readonly output: string }
  | { readonly status: "shared" };

export interface SubAgentRunResult {
  output: string;
  stepCount: number;
  changes?: SubAgentChanges;
}

export interface SubAgentToolOptions {
  run: (task: SubAgentInput) => Effect.Effect<SubAgentRunResult, SubAgentError>;
}

const onMachine = (step: string) => (error: SandboxError) =>
  new SubAgentError({ message: `${step}: ${error.message}`, cause: error });

const git = (session: SandboxSession, step: string, command: string) =>
  runSandboxCommand(session, command).pipe(
    Effect.mapError(onMachine(step)),
    Effect.flatMap((result) => result.exitCode === 0
      ? Effect.succeed(result.stdout ?? "")
      : Effect.fail(new SubAgentError({ message: `${step}: ${(result.output || result.stdout || "").trim().slice(-APPLY_OUTPUT_BYTES)}` }))),
  );

const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);

const RESET_COMMAND = "set -e; git rev-parse HEAD; git reset -q --hard HEAD; git clean -fdq";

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

export const runOnForkedMachine = Effect.fn("runOnForkedMachine")(function* (
  parent: SandboxSession,
  applyPatches: Semaphore.Semaphore,
  run: (session: SandboxSession) => Effect.Effect<SubAgentRunResult, SubAgentError>,
) {
  const sandboxes = yield* Sandboxes;
  const forked = yield* Effect.acquireRelease(
    sandboxes.fork({ provider: parent.provider, sandboxId: parent.sandbox.id }).pipe(
      Effect.mapError(onMachine("Could not fork the parent machine")),
    ),
    Option.match({
      onNone: () => Effect.void,
      onSome: (machine) => sandboxes.delete({ provider: machine.provider, sandboxId: machine.id }).pipe(
        Effect.tapCause((cause) => Effect.logWarning("Could not delete the sub-agent machine.", cause)),
        Effect.ignore,
      ),
    }),
  );
  if (Option.isNone(forked)) {
    const result = yield* run(parent);
    return { ...result, changes: { status: "shared" } } satisfies SubAgentRunResult;
  }

  const machine = forked.value;
  const sdk = yield* machine.attach.pipe(Effect.mapError(onMachine("Could not connect to the sub-agent machine")));
  const session: SandboxSession = { provider: machine.provider, sandbox: machine, sdk, workDir: parent.workDir };
  const [head] = lines(yield* git(session, "Could not check out a clean workspace", RESET_COMMAND));
  if (!head) return yield* new SubAgentError({ message: "Could not read the workspace HEAD." });

  const result = yield* run(session);

  const patch = `/tmp/autopr-sub-agent-${machine.id}.patch`;
  const files = lines(yield* git(session, "Could not collect the sub-agent's changes", diffCommand(head, patch)));
  if (files.length === 0) return { ...result, changes: { status: "applied", files } } satisfies SubAgentRunResult;

  const bytes = yield* sdkCall(machine.provider, machine.id, () => sdk.files.read(patch, { as: "bytes" })).pipe(
    Effect.mapError(onMachine("Could not read the sub-agent's patch")),
  );
  yield* sdkCall(parent.provider, parent.sandbox.id, () => parent.sdk.files.write(patch, bytes)).pipe(
    Effect.mapError(onMachine("Could not copy the sub-agent's patch")),
  );
  const applied = yield* runSandboxCommand(parent, applyCommand(patch)).pipe(
    Effect.mapError(onMachine("Could not apply the sub-agent's patch")),
    applyPatches.withPermits(1),
  );
  const changes: SubAgentChanges = applied.exitCode === 0
    ? { status: "applied", files }
    : { status: "conflict", files, patch, output: (applied.output || applied.stdout || "").trim().slice(-APPLY_OUTPUT_BYTES) };
  return { ...result, changes } satisfies SubAgentRunResult;
}, Effect.scoped);

function describeChanges(changes: SubAgentChanges | undefined) {
  if (!changes) return undefined;
  if (changes.status === "shared") {
    return "This sandbox provider cannot fork machines, so the sub-agent edited your workspace directly. Check git diff before relying on it.";
  }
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

export const makeSubAgentTool = Effect.fn("makeSubAgentTool")(function* (options: SubAgentToolOptions) {
  const slots = yield* Semaphore.make(MAX_CONCURRENT_SUB_AGENTS);
  const services = yield* Effect.context<never>();

  const execute = Effect.fn("sub-agent.execute")(function* (input: SubAgentInput) {
    const result = yield* options.run(input).pipe(
      slots.withPermitsIfAvailable(1),
      Effect.flatMap(Option.match({
        onNone: () => Effect.fail(new SubAgentError({
          message: `sub-agent supports at most ${MAX_CONCURRENT_SUB_AGENTS} concurrent tasks in one agent run.`,
        })),
        onSome: Effect.succeed,
      })),
    );
    const output = truncateToolOutput(
      result.output.trim() || "The sub-agent completed without a text response.",
      { direction: "tail" },
    );
    const changes = describeChanges(result.changes);
    return {
      content: [`Sub-agent completed: ${input.description}`, changes, output.text].filter(Boolean).join("\n\n"),
      details: {
        description: input.description,
        status: "completed" as const,
        stepCount: result.stepCount,
        output: output.text,
        changes: result.changes,
        outputStats: {
          totalBytes: output.totalBytes,
          totalLines: output.totalLines,
          outputBytes: output.outputBytes,
          outputLines: output.outputLines,
          truncatedBy: output.truncatedBy,
        },
        truncated: output.truncated,
      },
    };
  });

  return tool<SubAgentInput, Effect.Success<ReturnType<typeof execute>>, Record<string, never>>({
    title: "sub-agent",
    description:
      "Delegate one concrete, bounded subtask to an isolated coding agent and wait for its result. " +
      "The sub-agent uses your authenticated model, receives only the supplied prompt, and cannot delegate again. " +
      `Use access "read" (the default) to investigate: it shares your machine and workspace and has no file-editing tools. ` +
      `Use access "write" to make changes: it gets its own copy of your machine at your current HEAD with a clean working tree, so it does not see your uncommitted changes; when it finishes, its changes are applied to your workspace and the result lists the applied files or the conflict. ` +
      `Issue separate sub-agent calls in parallel for independent tasks, giving writers disjoint file scopes; at most ${MAX_CONCURRENT_SUB_AGENTS} can run concurrently. ` +
      "Do not delegate the immediate blocking task or duplicate work.",
    inputSchema: subAgentInputSchema,
    toModelOutput: ({ output }) => toTextModelOutput(output),
    execute: (input, { abortSignal }) => Effect.runPromiseWith(services)(execute(input), { signal: abortSignal }),
  });
});
