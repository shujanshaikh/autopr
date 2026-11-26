import type {
  GitWorkflowAction,
  GitWorkflowFailure,
  GitWorkflowPhase,
  GitWorkflowPhaseResult,
  GitWorkflowPushResult,
} from "@autopr/backend/convex/lib/gitWorkflow";
import { phasesForGitWorkflowAction } from "@autopr/backend/convex/lib/gitWorkflow";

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
export function gitWorkflowCheckpoint(source: GitWorkflowCheckpoint): GitWorkflowCheckpoint {
  return Object.fromEntries(
    checkpointFields.flatMap((field) => source[field] === undefined ? [] : [[field, source[field]]]),
  ) as GitWorkflowCheckpoint;
}

export type GitWorkflowPhaseOutput = GitWorkflowCheckpoint & {
  status?: "succeeded" | "skipped";
  summary: string;
  diagnostics?: string;
};

export class GitWorkflowPhaseError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly recoveryAction?: string;
  readonly diagnostics?: string;

  constructor(options: {
    code: string;
    message: string;
    retryable?: boolean;
    recoveryAction?: string;
    diagnostics?: string;
  }) {
    super(options.message);
    this.name = "GitWorkflowPhaseError";
    this.code = options.code;
    this.retryable = options.retryable ?? true;
    this.recoveryAction = options.recoveryAction;
    this.diagnostics = options.diagnostics;
  }
}

export type GitWorkflowPhaseHandlers = Record<
  GitWorkflowPhase,
  (checkpoint: GitWorkflowCheckpoint) => Promise<GitWorkflowPhaseOutput>
>;

/** The persisted failure and phase result for `error` in `phase`. */
export function failedGitWorkflowPhase(error: GitWorkflowPhaseError, phase: GitWorkflowPhase, startedAt: number) {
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
    completedAt: Date.now(),
    summary: failure.message,
    diagnostics: failure.diagnostics,
    failure,
  };
  return { failure, result };
}

/**
 * Runs the action's phases that have not succeeded yet, persisting each
 * result through the callbacks. A failing phase is recorded and rethrown as
 * the GitWorkflowPhaseError `toPhaseError` maps it to.
 */
export async function executeResumableGitWorkflow(options: {
  action: GitWorkflowAction;
  phaseResults: readonly GitWorkflowPhaseResult[];
  checkpoint: GitWorkflowCheckpoint;
  handlers: GitWorkflowPhaseHandlers;
  toPhaseError: (error: unknown, phase: GitWorkflowPhase) => GitWorkflowPhaseError;
  onPhaseStart: (phase: GitWorkflowPhase) => Promise<void>;
  onPhaseComplete: (
    result: GitWorkflowPhaseResult,
    checkpoint: GitWorkflowCheckpoint,
  ) => Promise<void>;
  onPhaseFailure: (result: GitWorkflowPhaseResult, failure: GitWorkflowFailure) => Promise<void>;
}) {
  const completed = new Set(
    options.phaseResults
      .filter((result) => result.status === "succeeded" || result.status === "skipped")
      .map((result) => result.phase),
  );
  let checkpoint = gitWorkflowCheckpoint(options.checkpoint);

  for (const phase of phasesForGitWorkflowAction(options.action)) {
    if (completed.has(phase)) continue;
    const startedAt = Date.now();
    await options.onPhaseStart(phase);
    try {
      const output = await options.handlers[phase](checkpoint);
      checkpoint = { ...checkpoint, ...gitWorkflowCheckpoint(output) };
      await options.onPhaseComplete({
        phase,
        status: output.status ?? "succeeded",
        startedAt,
        completedAt: Date.now(),
        summary: output.summary,
        diagnostics: output.diagnostics,
      }, checkpoint);
    } catch (error) {
      const phaseError = options.toPhaseError(error, phase);
      const { failure, result } = failedGitWorkflowPhase(phaseError, phase, startedAt);
      await options.onPhaseFailure(result, failure);
      throw phaseError;
    }
  }

  return checkpoint;
}
