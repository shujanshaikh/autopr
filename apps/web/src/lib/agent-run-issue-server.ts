import { Clock, Effect, Predicate } from "effect";

import type { RunIssue as AgentRunIssue } from "@autopr/backend/convex/lib/agentRun";
import { displayAgentError, errorProperty } from "@autopr/shared/agent-error";

export const agentRunIssueFromError = Effect.fnUntraced(function* (error: unknown, runId: string, attempt: number) {
  const stepName = errorProperty(error, "stepName");
  const errorAttempt = errorProperty(error, "attempt");
  const retryCount = errorProperty(error, "retryCount");
  const issue: AgentRunIssue = {
    runId,
    stepName: Predicate.isString(stepName) && stepName.length > 0 ? stepName : undefined,
    attempt: Predicate.isNumber(errorAttempt) && Number.isFinite(errorAttempt) ? errorAttempt : attempt,
    retryCount: Predicate.isNumber(retryCount) && Number.isFinite(retryCount) ? retryCount : Math.max(0, attempt - 1),
    message: displayAgentError(error),
    errorStack: error instanceof Error ? error.stack : undefined,
    occurredAt: yield* Clock.currentTimeMillis,
  };
  return issue;
});
