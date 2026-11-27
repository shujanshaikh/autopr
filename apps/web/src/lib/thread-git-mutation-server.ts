import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";

import { convexMutation } from "#/lib/legacy-server-adapters";
import { threadGitActionLabels, type ThreadGitAction } from "@autopr/backend/convex/lib/threadGitActions";

export class ThreadGitMutationConflictError extends Error {
  constructor(activeAction?: string) {
    super(
      activeAction
        ? `Another Git operation (${threadGitActionLabels[activeAction as ThreadGitAction] ?? activeAction.replaceAll("_", " ")}) is already running for this thread.`
        : "Another Git operation is already running for this thread.",
    );
    this.name = "ThreadGitMutationConflictError";
  }
}

/** Runs `run` while holding the thread's Git lock, for pulls and branch renames. */
export async function withThreadGitMutation<T>(options: {
  threadId: string;
  action: "pull" | "rename_branch";
  run: () => Promise<T>;
}): Promise<T> {
  const mutationId = crypto.randomUUID();
  const lock = await convexMutation(api.threads.beginGitMutation, {
    threadId: options.threadId,
    mutationId,
    action: options.action,
  });

  if (!lock.acquired) {
    throw new ThreadGitMutationConflictError(lock.activeAction);
  }

  try {
    return await options.run();
  } finally {
    await convexMutation(api.threads.endGitMutation, {
      threadId: options.threadId,
      mutationId,
    }).catch((error: unknown) => {
      // The lock then holds until its lease expires.
      console.error("Could not release the thread Git lock", error);
    });
  }
}
