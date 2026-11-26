import { v, type Infer } from "convex/values";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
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

export function boundedRunIssue(issue: RunIssue): RunIssue {
  return {
    ...issue,
    message: boundedError(issue.message),
    errorStack: issue.errorStack ? boundedError(issue.errorStack, 8_000) : undefined,
  };
}

/**
 * Ends the thread's live run. Every run-ending writer (task or session
 * transport, success or issue) goes through here, so each one marks the git
 * status stale for the agent's changes.
 */
export async function endRun(
  ctx: MutationCtx,
  thread: Doc<"threads">,
  patch: Partial<Doc<"threads">> = {},
) {
  const now = Date.now();
  await ctx.db.patch(thread._id, {
    currentRunId: undefined,
    currentRunTransport: undefined,
    isLive: false,
    gitStatusInvalidatedAt: now,
    gitStatusInvalidationReason: "agent_changes",
    updatedAt: now,
    ...patch,
  });
}
