import { v, type Infer } from "convex/values";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { findOwnedProject } from "./auth";
import { boundedError } from "./errors";
import { threadOwnsMachine } from "./threadMachine";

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

export async function markThreadSandboxStarted(ctx: MutationCtx, thread: Doc<"threads">, now: number) {
  if (threadOwnsMachine(thread)) {
    if (thread.sandboxId && !thread.sandboxDeletionClaim) {
      await ctx.db.patch(thread._id, { sandboxRuntimeStatus: "started", sandboxLastActiveAt: now });
    }
    return;
  }
  const project = await findOwnedProject(ctx, thread.projectId, thread.authorId);
  if (project && project.sandboxRuntimeStatus !== "started") {
    await ctx.db.patch(project._id, { sandboxRuntimeStatus: "started", sandboxRuntimeCheckedAt: now });
  }
}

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
