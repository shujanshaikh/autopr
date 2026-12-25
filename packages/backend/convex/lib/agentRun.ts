import { MAX_SUBAGENT_DEPTH, subagentDepth } from "@autopr/shared/subagent";
import { activeRun, isThreadBusy, queuedRun } from "@autopr/shared/thread-run";
import { v, type Infer } from "convex/values";
import { Clock, Effect } from "effect";

import type { Doc } from "../_generated/dataModel";
import { findOwnedThread } from "./auth";
import { isStoppedAutomaticRun, type RunOutcome } from "./autopilot";
import { boundedError } from "./errors";
import { dbWrite } from "./functions";
import { isGitLeaseActive } from "./gitWorkflow";
import { findSubagentAncestor, machineOwnerId, subagentDescendants, subagentsOf, type SubagentState } from "./subagent";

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
  v.object({ status: v.literal("running"), runId: v.string(), assistantMessageId: v.string(), stopped: v.optional(v.boolean()) }),
);

export const lastRunValidator = v.object({
  runId: v.string(),
  issue: v.optional(runIssueValidator),
  stop: v.optional(v.object({ diagnostic: v.optional(runIssueValidator) })),
});

export const MAX_RUN_RECOVERIES = 3;

export function boundedRunIssue(issue: RunIssue): RunIssue {
  return {
    ...issue,
    message: boundedError(issue.message),
    errorStack: issue.errorStack ? boundedError(issue.errorStack, 8_000) : undefined,
  };
}

export const machineThread = Effect.fnUntraced(function* (thread: Doc<"threads">) {
  const ownerId = machineOwnerId(thread);
  if (!ownerId) return thread;
  return (yield* findOwnedThread(ownerId, thread.authorId)) ?? thread;
});

export const markThreadSandboxStarted = Effect.fnUntraced(function* (sourceThread: Doc<"threads">, now: number) {
  const thread = yield* machineThread(sourceThread);
  if (thread.sandboxId && !thread.sandboxDeletionClaim) {
    yield* dbWrite((db) => db.patch(thread._id, { sandboxRuntimeStatus: "started", sandboxLastActiveAt: now }));
  }
});

export const endRun = Effect.fnUntraced(function* (
  thread: Doc<"threads">,
  finished: { runId?: string; issue?: RunIssue; assistantMessageId?: string; outcome?: RunOutcome },
  patch: Partial<Doc<"threads">> = {},
) {
  const now = yield* Clock.currentTimeMillis;
  const { lastRun } = thread;
  const { runId } = finished;
  const queued = queuedRun(thread);
  const running = activeRun(thread);
  const previous = lastRun?.runId === runId ? lastRun : undefined;
  const stop = running?.stopped || (queued && finished.outcome === "cancelled") ? {} : previous?.stop;
  const afterStop = stop && finished.issue?.runId === runId;
  const ended = !thread.parentThreadId && Boolean(running);
  const settled = Boolean(running) || Boolean(runId && runId !== lastRun?.runId);
  const state = settled && thread.subagent?.startedAt ? thread.subagent : undefined;
  const subagent: SubagentState | undefined = !state ? undefined
    : stop ? { ...state, rest: "idle", deferredReportAt: undefined }
    : (yield* descendantsOutstanding(thread, now)) ? { ...state, rest: "done", deferredReportAt: now }
    : { ...state, rest: "done", deferredReportAt: undefined, reportAt: now, reportReleasedByRunId: runId };
  yield* dbWrite((db) => db.patch(thread._id, {
    run: queued?.assistantMessageId === finished.assistantMessageId ? undefined : queued,
    ...(runId ? { lastRun: {
      runId,
      issue: afterStop ? previous?.issue : finished.issue ?? lastRun?.issue,
      stop: afterStop ? { diagnostic: finished.issue } : stop,
    } } : {}),
    ...(ended ? { unreadAt: now } : {}),
    ...(thread.autopilot?.pendingWake && isStoppedAutomaticRun(thread, runId ?? running?.runId)
      ? { autopilot: { ...thread.autopilot, pendingWake: undefined, updatedAt: now } }
      : {}),
    ...(thread.pilotThreadId && settled && !running?.stopped ? { crewReportAt: now } : {}),
    ...(subagent ? { subagent } : {}),
    gitStatusInvalidatedAt: now,
    gitStatusInvalidationReason: "agent_changes",
    updatedAt: now,
    ...patch,
  }));
  const machine = yield* machineThread(thread);
  if (machine !== thread) {
    yield* dbWrite((db) => db.patch(machine._id, { gitStatusInvalidatedAt: now, gitStatusInvalidationReason: "agent_changes" }));
  }

  if (!subagent || !stop) return;
  const ancestor = yield* findSubagentAncestor(subagent, thread.authorId, (candidate) => candidate.deferredReportAt !== undefined);
  if (!ancestor || isThreadBusy(ancestor.parent, now) || (yield* descendantsOutstanding(ancestor.parent, now))) return;
  const { deferredReportAt, ...report } = ancestor.subagent;
  const recipient = yield* findOwnedThread(report.parentThreadId, thread.authorId);
  const reportReleasedByRunId = isThreadBusy(recipient, now) ? undefined : running?.runId ?? runId;
  yield* dbWrite((db) => db.patch(ancestor.parent._id, {
    subagent: { ...report, reportAt: deferredReportAt, reportReleasedByRunId },
  }));
});

const descendantsOutstanding = Effect.fnUntraced(function* (thread: Doc<"threads">, now: number) {
  const descendants = yield* subagentDescendants(thread);
  return descendants.some((descendant) => isThreadBusy(descendant, now) || descendant.subagent?.reportAt !== undefined);
});

const MAX_BATCH_CHECK_THREADS = 24;
const QUEUED_MESSAGE_GRACE_MS = 5_000;

export const nothingToBatch = Effect.fnUntraced(function* (threadId: string, authorId: string) {
  const now = yield* Clock.currentTimeMillis;
  const thread = yield* findOwnedThread(threadId, authorId);
  if (!thread || isThreadBusy(thread, now) || isGitLeaseActive(thread, now)) return false;
  if (now - thread.updatedAt < QUEUED_MESSAGE_GRACE_MS) return false;
  const machine = yield* machineThread(thread);
  if (isGitLeaseActive(machine, now) || machine.sandboxDeletionClaim) return false;
  const descendants = yield* subagentsOf(thread);
  if (descendants.some((child) => isThreadBusy(child, now))) return false;
  for (const descendant of descendants) {
    if (descendants.length > MAX_BATCH_CHECK_THREADS) return false;
    if (subagentDepth(descendant.subagent?.path) >= MAX_SUBAGENT_DEPTH) continue;
    const nested = yield* subagentsOf(descendant);
    if (nested.some((child) => isThreadBusy(child, now) || child.subagent?.reportAt !== undefined)) return false;
    descendants.push(...nested);
  }
  return true;
});
