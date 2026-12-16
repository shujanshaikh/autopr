"use node";

import { Sandboxes } from "@autopr/agent/sandbox";
import { type Infer, v } from "convex/values";
import { Clock, Effect } from "effect";

import { internal } from "./_generated/api";
import { internalAction } from "./_generated/server";
import { type ActionContext, runAfter, runMutation, runQuery } from "./lib/action";
import { ClientError, type ConvexFailure } from "./lib/errors";
import { asBoatOwner } from "./lib/boatCredentials";
import type { BoatOAuth } from "./lib/boatOAuth";
import { runNodeAction } from "./lib/nodeRuntime";
import { isMissingSandbox } from "./lib/threadMachine";
import { ThreadWorkspaces } from "./lib/threadWorkspaces";

const IDLE_CLEANUP_BATCH = 50;
const MERGED_RETRY_DELAY_MS = 5 * 60_000;

export const cleanupIdleThreadMachines: Effect.Effect<null, ConvexFailure, ActionContext | BoatOAuth | Sandboxes> = Effect.gen(function* () {
  const now = yield* Clock.currentTimeMillis;
  const idle = yield* runQuery(internal.threads.listIdleThreadMachinesInternal, { now, limit: IDLE_CLEANUP_BATCH });
  yield* Effect.forEach(idle, (machine) => Effect.gen(function* () {
    const { threadId, idleSince } = machine;
    const key = { threadId, sandboxId: machine.sandboxId ?? undefined, idleSince };
    const defer = (activeAt?: number, attemptId?: string) =>
      runMutation(internal.threads.deferIdleThreadMachineDeletionInternal, { ...key, activeAt, attemptId });
    if (machine.sandboxId === null) {
      yield* defer();
      return;
    }
    const { sandboxId } = machine;
    const status = yield* Sandboxes.use((sandboxes) => sandboxes.status(sandboxId)).pipe(
      Effect.catchReason("SandboxError", "SandboxNotFound", () => Effect.succeed({ status: "unknown" as const, rawState: "deleted" })),
      Effect.tapError(() => defer(idleSince - 1)),
    );
    const alreadyDeleting = isMissingSandbox(status.rawState);
    if (!alreadyDeleting && status.status !== "stopped") {
      yield* defer(yield* Clock.currentTimeMillis);
      return;
    }
    const attempt = { threadId, sandboxId, attemptId: crypto.randomUUID() };
    const claimed = yield* runMutation(internal.threads.claimIdleThreadMachineDeletionInternal, { ...attempt, idleSince });
    if (!claimed) {
      yield* defer(idleSince - 1);
      return;
    }
    if (!alreadyDeleting) {
      yield* Sandboxes.use((sandboxes) => sandboxes.delete(sandboxId)).pipe(
        Effect.tapError(() => defer(idleSince - 1, attempt.attemptId)),
      );
    }
    yield* runMutation(internal.threads.markThreadMachineDeletedInternal, attempt);
  }).pipe(
    asBoatOwner(machine.sandboxId === null ? undefined : machine.authorId),
    Effect.catch((error) => Effect.logWarning("Could not delete an idle thread machine", error)),
  ), {
    concurrency: 4,
    discard: true,
  });
  return null;
});

export const deleteIdleThreadMachines = internalAction({
  args: {},
  returns: v.null(),
  handler: (ctx): Promise<null> => runNodeAction(ctx, cleanupIdleThreadMachines),
});

const mergedMachineArgs = v.object({
  authorId: v.string(),
  projectId: v.string(),
  threadId: v.string(),
  sandboxId: v.string(),
  headSha: v.string(),
  mergedAt: v.number(),
  retryUntil: v.number(),
});

export const cleanupMergedThreadMachine = Effect.fn("cleanupMergedThreadMachine")(function* (
  args: Infer<typeof mergedMachineArgs>,
): Effect.fn.Return<null, ConvexFailure, ActionContext | BoatOAuth | ThreadWorkspaces> {
  const { authorId, projectId, threadId, sandboxId, headSha, mergedAt, retryUntil } = args;
  if (!(yield* runQuery(internal.threads.isMergedMachineUnusedInternal, { threadId, sandboxId, mergedAt }))) return null;
  yield* ThreadWorkspaces.use((workspaces) =>
    workspaces.deleteMerged({ authorId, projectId, threadId }, { sandboxId, headSha })).pipe(
    asBoatOwner(authorId),
    Effect.catch((error) => Effect.gen(function* () {
      if (error instanceof ClientError && error.code === "THREAD_WORKTREE_DIRTY") return;
      if ((yield* Clock.currentTimeMillis) + MERGED_RETRY_DELAY_MS > retryUntil) {
        return yield* Effect.logWarning("Could not delete a merged thread machine; the idle cleanup will", error);
      }
      yield* runAfter(MERGED_RETRY_DELAY_MS, internal.threadMachineActions.deleteMergedThreadMachine, args);
    })),
  );
  return null;
});

export const deleteMergedThreadMachine = internalAction({
  args: mergedMachineArgs,
  returns: v.null(),
  handler: (ctx, args): Promise<null> => runNodeAction(ctx, cleanupMergedThreadMachine(args)),
});
