import { activeRun, queuedRun } from "@autopr/shared/thread-run";
import { v, type Infer } from "convex/values";
import { Clock, Effect } from "effect";

import type { Doc } from "../_generated/dataModel";
import { findOwnedThread } from "./auth";
import { boundedError } from "./errors";
import { dbWrite } from "./functions";

export const messageRoleValidator = v.union(v.literal("system"), v.literal("user"), v.literal("assistant"));

export const runIssueValidator = v.object({
  runId: v.string(),
  stepName: v.optional(v.string()),
  attempt: v.optional(v.number()),
  retryCount: v.optional(v.number()),
  message: v.string(),
  errorStack: v.optional(v.string()),
  occurredAt: v.number(),
});

export type RunIssue = Infer<typeof runIssueValidator>;

export const threadRunValidator = v.union(
  v.object({ status: v.literal("queued"), assistantMessageId: v.string(), expiresAt: v.number() }),
  v.object({
    status: v.literal("running"),
    runId: v.string(),
    assistantMessageId: v.string(),
    stopped: v.optional(v.boolean()),
    staleAt: v.optional(v.number()),
  }),
);

export const agentSaveValidator = v.object({ runId: v.string(), seq: v.number() });
export type AgentSave = Infer<typeof agentSaveValidator>;

export function supersedesAgentSave(next: AgentSave | undefined, stored: AgentSave | undefined, currentRunId: string | undefined) {
  if (!next || !stored) return true;
  if (next.runId === stored.runId) return next.seq > stored.seq;
  return next.runId === currentRunId;
}

export const lastRunValidator = v.object({ runId: v.string(), issue: v.optional(runIssueValidator) });

export const MAX_RUN_RECOVERIES = 3;
export const RUN_HEARTBEAT_EVERY_MS = 60_000;
export const RUN_HEARTBEAT_STALE_MS = 5 * 60_000;

export function boundedRunIssue(issue: RunIssue): RunIssue {
  return {
    ...issue,
    message: boundedError(issue.message),
    errorStack: issue.errorStack ? boundedError(issue.errorStack, 8_000) : undefined,
  };
}

export const machineThread = Effect.fnUntraced(function* (thread: Doc<"threads">) {
  if (!thread.parentThreadId) return thread;
  return (yield* findOwnedThread(thread.parentThreadId, thread.authorId)) ?? thread;
});

export const markThreadSandboxStarted = Effect.fnUntraced(function* (sourceThread: Doc<"threads">, now: number) {
  const thread = yield* machineThread(sourceThread);
  if (thread.sandboxId && !thread.sandboxDeletionClaim) {
    yield* dbWrite((db) => db.patch(thread._id, { sandboxRuntimeStatus: "started", sandboxLastActiveAt: now }));
  }
});

export const endRun = Effect.fnUntraced(function* (
  thread: Doc<"threads">,
  finished: { runId?: string; issue?: RunIssue; assistantMessageId?: string },
  patch: Partial<Doc<"threads">> = {},
) {
  const now = yield* Clock.currentTimeMillis;
  const { lastRun } = thread;
  const { runId } = finished;
  const queued = queuedRun(thread);
  const ended = !thread.parentThreadId && Boolean(activeRun(thread));
  yield* dbWrite((db) => db.patch(thread._id, {
    run: queued?.assistantMessageId === finished.assistantMessageId ? undefined : queued,
    ...(runId ? { lastRun: { runId, issue: finished.issue ?? lastRun?.issue } } : {}),
    ...(ended ? { unreadAt: now } : {}),
    ...(thread.pilotThreadId && (ended || (runId && runId !== lastRun?.runId)) ? { crewReportAt: now } : {}),
    gitStatusInvalidatedAt: now,
    gitStatusInvalidationReason: "agent_changes",
    updatedAt: now,
    ...patch,
  }));
  const machine = yield* machineThread(thread);
  if (machine !== thread) {
    yield* dbWrite((db) => db.patch(machine._id, { gitStatusInvalidatedAt: now, gitStatusInvalidationReason: "agent_changes" }));
  }
});
