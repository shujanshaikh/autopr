import { activeRun, queuedRun } from "@autopr/shared/thread-run";
import { v, type Infer } from "convex/values";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { findOwnedThread } from "./auth";
import { boundedError } from "./errors";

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

export const lastRunValidator = v.object({ runId: v.string(), issue: v.optional(runIssueValidator) });

export const MAX_RUN_RECOVERIES = 3;

export function boundedRunIssue(issue: RunIssue): RunIssue {
  return {
    ...issue,
    message: boundedError(issue.message),
    errorStack: issue.errorStack ? boundedError(issue.errorStack, 8_000) : undefined,
  };
}

export async function machineThread(ctx: QueryCtx, thread: Doc<"threads">) {
  if (!thread.parentThreadId) return thread;
  return await findOwnedThread(ctx, thread.parentThreadId, thread.authorId) ?? thread;
}

export async function markThreadSandboxStarted(ctx: MutationCtx, sourceThread: Doc<"threads">, now: number) {
  const thread = await machineThread(ctx, sourceThread);
  if (thread.sandboxId && !thread.sandboxDeletionClaim) {
    await ctx.db.patch(thread._id, { sandboxRuntimeStatus: "started", sandboxLastActiveAt: now });
  }
}

export async function endRun(
  ctx: MutationCtx,
  thread: Doc<"threads">,
  finished: { runId?: string; issue?: RunIssue; assistantMessageId?: string },
  patch: Partial<Doc<"threads">> = {},
) {
  const now = Date.now();
  const { lastRun } = thread;
  const { runId } = finished;
  const queued = queuedRun(thread);
  const ended = !thread.parentThreadId && Boolean(activeRun(thread));
  await ctx.db.patch(thread._id, {
    run: queued?.assistantMessageId === finished.assistantMessageId ? undefined : queued,
    ...(runId ? { lastRun: { runId, issue: finished.issue ?? lastRun?.issue } } : {}),
    ...(ended ? { unreadAt: now } : {}),
    ...(thread.pilotThreadId && (ended || (runId && runId !== lastRun?.runId)) ? { crewReportAt: now } : {}),
    gitStatusInvalidatedAt: now,
    gitStatusInvalidationReason: "agent_changes",
    updatedAt: now,
    ...patch,
  });
  const machine = await machineThread(ctx, thread);
  if (machine !== thread) {
    await ctx.db.patch(machine._id, { gitStatusInvalidatedAt: now, gitStatusInvalidationReason: "agent_changes" });
  }
}
