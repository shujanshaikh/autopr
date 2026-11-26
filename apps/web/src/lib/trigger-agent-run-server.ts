import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import { runs, type AnyRetrieveRunResult } from "@trigger.dev/sdk";

import { convexMutation } from "#/lib/convex-server";
import { AGENT_TASK_ID, agentRunTags } from "#/lib/trigger-agent-contract";

export type TriggerAgentRun = AnyRetrieveRunResult;

export type TriggerAgentRunLookup =
  | { status: "found"; run: TriggerAgentRun }
  | { status: "not-found" }
  | { status: "mismatch" };

export function isTriggerNotFoundError(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    (error as { status?: unknown }).status === 404
  );
}

export async function retrieveTriggerAgentRun(runId: string) {
  const run = await runs.retrieve(runId).catch((error: unknown) => {
    if (isTriggerNotFoundError(error)) {
      return null;
    }

    throw error;
  });

  return run;
}

/** Finds an agent run of this thread; a run of another task or thread is a `mismatch`. */
export async function lookupTriggerAgentRun(
  runId: string,
  thread: { projectId: string; threadId: string },
): Promise<TriggerAgentRunLookup> {
  const run = await retrieveTriggerAgentRun(runId);

  if (!run) {
    return { status: "not-found" };
  }

  if (
    run.taskIdentifier !== AGENT_TASK_ID ||
    agentRunTags(thread).some((tag) => !run.tags.includes(tag))
  ) {
    return { status: "mismatch" };
  }

  return { status: "found", run };
}

export async function reconcileThreadWithTriggerRun(
  threadId: string,
  runId: string,
  run: TriggerAgentRun | null,
) {
  // Trigger marks CANCELED as both completed and failed. Cancellation is a
  // user-controlled terminal state, not an agent failure to surface.
  if (run?.isFailed && !run.isCancelled) {
    await convexMutation(api.threads.recordAgentRunIssue, {
      threadId,
      issue: {
        runId,
        attempt: run.attemptCount > 0 ? run.attemptCount : undefined,
        retryCount: run.attemptCount > 0 ? Math.max(0, run.attemptCount - 1) : undefined,
        message: triggerRunFailureMessage(run.error),
        errorStack: run.error?.stackTrace,
        occurredAt: run.finishedAt?.getTime() ?? Date.now(),
      },
    });
    return;
  }

  await convexMutation(api.threads.markRunFinished, {
    threadId,
    runId,
  });
}

type TriggerRunError = {
  message?: string;
  stackTrace?: string;
};

const EXCEPTION_HEADER = /^[\w$.]*(?:Error|Exception)\b.*/;

function stackSummary(stackTrace: string | undefined): string | undefined {
  return stackTrace
    ?.split("\n")
    .map((line) => line.trim())
    .find((line) => EXCEPTION_HEADER.test(line));
}

/** Prefer the task's root exception over Trigger.dev's generic wrapper text. */
export function triggerRunFailureMessage(error: TriggerRunError | undefined): string {
  const message = error?.message?.trim();
  const generic =
    !message ||
    /trigger\.dev internal error/i.test(message) ||
    /TASK_RUN_[A-Z_]+/.test(message);

  if (generic) {
    const summary = stackSummary(error?.stackTrace);
    if (summary) return summary;
    return "Trigger.dev reported that the agent run failed.";
  }

  return message;
}
