import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import { threadGitActionLabels, type ThreadGitAction } from "@autopr/backend/convex/lib/threadGitActions";
import { Effect, Schema } from "effect";

import { ConvexServer } from "#/lib/convex-server";

/** Another Git operation holds the thread's Git lock. */
export class ThreadGitMutationConflictError extends Schema.TaggedError<ThreadGitMutationConflictError>()(
  "ThreadGitMutationConflictError",
  { activeAction: Schema.optional(Schema.String) },
) {
  override get message() {
    const { activeAction } = this;
    return activeAction
      ? `Another Git operation (${threadGitActionLabels[activeAction as ThreadGitAction] ?? activeAction.replaceAll("_", " ")}) is already running for this thread.`
      : "Another Git operation is already running for this thread.";
  }
}

/**
 * Holds the thread's Git lock, for pulls and branch renames, until the
 * surrounding scope closes. A held lock fails with `ThreadGitMutationConflictError`.
 */
export const threadGitLock = Effect.fn("threadGitLock")(function* (threadId: string, action: "pull" | "rename_branch") {
  const convex = yield* ConvexServer;
  const mutationId = yield* Effect.sync(() => crypto.randomUUID());
  yield* Effect.acquireRelease(
    Effect.flatMap(convex.mutation(api.threads.beginGitMutation, { threadId, mutationId, action }), (lock) =>
      lock.acquired ? Effect.void : Effect.fail(new ThreadGitMutationConflictError({ activeAction: lock.activeAction }))),
    () => convex.mutation(api.threads.endGitMutation, { threadId, mutationId }).pipe(
      // The lock then holds until its lease expires.
      Effect.catch((error) => Effect.logError("Could not release the thread Git lock", error)),
    ),
  );
});
