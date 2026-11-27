import type {
  GitWorkflowAction,
  GitWorkflowFailure,
  GitWorkflowPhase,
  GitWorkflowPhaseResult,
  GitWorkflowPushResult,
} from "@autopr/backend/convex/lib/gitWorkflow";
import { phasesForGitWorkflowAction } from "@autopr/backend/convex/lib/gitWorkflow";
import { Cause, Clock, Effect, Schema } from "effect";

export type GitWorkflowCheckpoint = {
  branch?: string;
  baseBranch?: string;
  commitSha?: string;
  commitMessage?: string;
  pushResult?: GitWorkflowPushResult;
  pullRequestNumber?: number;
  pullRequestUrl?: string;
};

const checkpointFields = [
  "branch",
  "baseBranch",
  "commitSha",
  "commitMessage",
  "pushResult",
  "pullRequestNumber",
  "pullRequestUrl",
] as const satisfies readonly (keyof GitWorkflowCheckpoint)[];

/** The checkpoint fields `source` defines, such as a persisted operation or a phase's output. */
function gitWorkflowCheckpoint(source: GitWorkflowCheckpoint): GitWorkflowCheckpoint {
  return Object.fromEntries(
    checkpointFields.flatMap((field) => source[field] === undefined ? [] : [[field, source[field]]]),
  ) as GitWorkflowCheckpoint;
}

export type GitWorkflowPhaseOutput = GitWorkflowCheckpoint & {
  status?: "succeeded" | "skipped";
  summary: string;
  diagnostics?: string;
};

/** A phase failed: what the operation records and the client is told. `retryable` defaults to true. */
export class GitWorkflowPhaseError extends Schema.TaggedError<GitWorkflowPhaseError>()("GitWorkflowPhaseError", {
  code: Schema.String,
  message: Schema.String,
  retryable: Schema.Boolean.pipe(Schema.withConstructorDefault(Effect.succeed(true))),
  recoveryAction: Schema.optional(Schema.String),
  diagnostics: Schema.optional(Schema.String),
}) {}

export type GitWorkflowPhaseHandlers<E, R> = Record<
  GitWorkflowPhase,
  (checkpoint: GitWorkflowCheckpoint) => Effect.Effect<GitWorkflowPhaseOutput, E, R>
>;

/** Where a workflow records its progress. */
export interface GitWorkflowJournal<E, R> {
  phaseStarted(phase: GitWorkflowPhase): Effect.Effect<void, E, R>;
  phaseCompleted(result: GitWorkflowPhaseResult, checkpoint: GitWorkflowCheckpoint): Effect.Effect<void, E, R>;
  phaseFailed(result: GitWorkflowPhaseResult, failure: GitWorkflowFailure): Effect.Effect<void, E, R>;
}

/** The persisted failure and phase result for `error` in `phase`. */
export function failedGitWorkflowPhase(error: GitWorkflowPhaseError, phase: GitWorkflowPhase, startedAt: number, completedAt: number) {
  const failure: GitWorkflowFailure = {
    code: error.code,
    message: error.message,
    phase,
    retryable: error.retryable,
    recoveryAction: error.recoveryAction,
    diagnostics: error.diagnostics,
  };
  const result: GitWorkflowPhaseResult = {
    phase,
    status: "failed",
    startedAt,
    completedAt,
    summary: failure.message,
    diagnostics: failure.diagnostics,
    failure,
  };
  return { failure, result };
}

/**
 * Runs the action's phases that have not succeeded yet, recording each result
 * in `journal`. A failing phase, defects included, is recorded and fails as
 * the `GitWorkflowPhaseError` that `toPhaseError` maps it to.
 */
export const executeResumableGitWorkflow = Effect.fnUntraced(function* <EH, RH, EJ, RJ>(options: {
  action: GitWorkflowAction;
  phaseResults: readonly GitWorkflowPhaseResult[];
  checkpoint: GitWorkflowCheckpoint;
  handlers: GitWorkflowPhaseHandlers<EH, RH>;
  toPhaseError: (error: unknown, phase: GitWorkflowPhase) => GitWorkflowPhaseError;
  journal: GitWorkflowJournal<EJ, RJ>;
}): Effect.fn.Return<GitWorkflowCheckpoint, GitWorkflowPhaseError | EJ, RH | RJ> {
  const { journal } = options;
  const completed = new Set(
    options.phaseResults
      .filter((result) => result.status === "succeeded" || result.status === "skipped")
      .map((result) => result.phase),
  );
  let checkpoint = gitWorkflowCheckpoint(options.checkpoint);

  for (const phase of phasesForGitWorkflowAction(options.action)) {
    if (completed.has(phase)) continue;
    const startedAt = yield* Clock.currentTimeMillis;
    yield* journal.phaseStarted(phase);
    const run: Effect.Effect<GitWorkflowCheckpoint, EH | EJ, RH | RJ> = Effect.gen(function* () {
      const output = yield* options.handlers[phase](checkpoint);
      const next = { ...checkpoint, ...gitWorkflowCheckpoint(output) };
      yield* journal.phaseCompleted({
        phase,
        status: output.status ?? "succeeded",
        startedAt,
        completedAt: yield* Clock.currentTimeMillis,
        summary: output.summary,
        diagnostics: output.diagnostics,
      }, next);
      return next;
    });
    checkpoint = yield* run.pipe(Effect.catchCause((cause) => Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.gen(function* () {
      const phaseError = options.toPhaseError(Cause.squash(cause), phase);
      const { failure, result } = failedGitWorkflowPhase(phaseError, phase, startedAt, yield* Clock.currentTimeMillis);
      yield* journal.phaseFailed(result, failure);
      return yield* phaseError;
    })));
  }

  return checkpoint;
});
