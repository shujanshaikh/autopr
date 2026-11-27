import { tool } from "ai";
import { Effect, Option, Schema, Semaphore } from "effect";

import { TrimmedText } from "../internal/schema";
import { toTextModelOutput, truncateToolOutput } from "./format";

const MAX_CONCURRENT_SUB_AGENTS = 4;

export const SubAgentInput = Schema.Struct({
  description: TrimmedText(1, 120, "A short, specific label for the delegated task."),
  prompt: TrimmedText(
    1,
    50_000,
    "A self-contained task prompt. Include the relevant context, expected result, and an explicit non-overlapping file scope when edits are allowed.",
  ),
});
export type SubAgentInput = typeof SubAgentInput.Type;

/** The sub-agent tool's AI SDK input schema. */
export const subAgentInputSchema = Schema.toStandardSchemaV1(Schema.toStandardJSONSchemaV1(SubAgentInput));

/** The sub-agent tool refused a task, or the sub-agent failed. */
export class SubAgentError extends Schema.TaggedError<SubAgentError>()("SubAgentError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface SubAgentRunResult {
  output: string;
  stepCount: number;
}

export interface SubAgentToolOptions {
  /** Runs one delegated task; interrupting it cancels the sub-agent. */
  run: (task: SubAgentInput) => Effect.Effect<SubAgentRunResult, SubAgentError>;
}

/** A Promise sub-agent runner. `abortSignal` fires when the parent turn stops waiting. */
export interface SubAgentTask extends SubAgentInput {
  abortSignal?: AbortSignal;
}
export type RunSubAgent = (task: SubAgentTask) => Promise<SubAgentRunResult>;

/** Adapts a Promise runner to `SubAgentToolOptions.run`. */
export function subAgentRunner(run: RunSubAgent): SubAgentToolOptions["run"] {
  return (task) => Effect.tryPromise({
    try: (abortSignal) => run({ ...task, abortSignal }),
    catch: (cause) => new SubAgentError({ message: cause instanceof Error ? cause.message : String(cause), cause }),
  });
}

/** Delegates bounded tasks to isolated agents, at most four at a time per tool. */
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
    return {
      content: `Sub-agent completed: ${input.description}\n\n${output.text}`,
      details: {
        description: input.description,
        status: "completed" as const,
        stepCount: result.stepCount,
        output: output.text,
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
      `Delegate one concrete, bounded subtask to an isolated coding agent and wait for its result. ` +
      `The sub-agent shares the selected sandbox workspace and authenticated model with its parent, receives only the supplied prompt, and cannot delegate again. ` +
      `Issue separate sub-agent calls in parallel for independent tasks with disjoint write scopes; at most ${MAX_CONCURRENT_SUB_AGENTS} can run concurrently. ` +
      "Do not delegate the immediate blocking task, duplicate work, or send overlapping edits.",
    inputSchema: subAgentInputSchema,
    toModelOutput: ({ output }) => toTextModelOutput(output),
    execute: (input, { abortSignal }) => Effect.runPromiseWith(services)(execute(input), { signal: abortSignal }),
  });
});
