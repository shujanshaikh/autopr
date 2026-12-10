import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import { Effect } from "effect";

import { ApiError, loadThread } from "#/lib/api-route-server";
import { ConvexServer } from "#/lib/convex-server";
import { cancelTurnWorker, lookupTriggerAgentRun, reconcileThreadWithTriggerRun } from "#/lib/trigger-agent-run-server";

const NO_RECOVERY = { recover: false };

export const stopAgentRun = Effect.fn("stopAgentRun")(function* (params: { projectId: string; threadId: string; runId: string }) {
  const { threadId, runId } = params;
  yield* loadThread(params);
  const lookup = yield* lookupTriggerAgentRun(runId, params);

  if (lookup.status === "mismatch") {
    yield* reconcileThreadWithTriggerRun(threadId, runId, null, NO_RECOVERY);
    return yield* new ApiError({ status: 404, code: "AGENT_RUN_NOT_FOUND", message: "Agent run not found." });
  }
  if (lookup.status === "not-found") {
    yield* reconcileThreadWithTriggerRun(threadId, runId, null, NO_RECOVERY);
    return { alreadyCompleted: true };
  }
  const assistantMessageId = lookup.run.metadata?.assistantMessageId;
  const activeRunId = yield* ConvexServer.use((convex) => convex.mutation(api.threads.stopActiveTurn, {
    threadId,
    runId,
    ...(typeof assistantMessageId === "string" ? { assistantMessageId } : {}),
  }));
  const replacement = activeRunId && activeRunId !== runId ? activeRunId : undefined;

  if (lookup.run.isCompleted) {
    yield* reconcileThreadWithTriggerRun(threadId, runId, lookup.run, NO_RECOVERY);
    if (replacement) yield* cancelTurnWorker(params, replacement, NO_RECOVERY);
    return { alreadyCompleted: !replacement };
  }

  const cancelled = yield* cancelTurnWorker(params, runId, NO_RECOVERY);
  if (replacement) yield* cancelTurnWorker(params, replacement, NO_RECOVERY);
  return { alreadyCompleted: Boolean(cancelled?.isCompleted && !cancelled.isCancelled) };
});
