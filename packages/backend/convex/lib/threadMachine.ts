import { type Infer, v } from "convex/values";
import { Effect } from "effect";

import { ClientError } from "./errors";

export const THREAD_MACHINE_IDLE_DELETE_MS = 14 * 24 * 60 * 60_000;
export const THREAD_MACHINE_DELETION_LEASE_MS = 15 * 60_000;
export const SETUP_SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

export const setupSnapshotValidator = v.object({
  snapshotId: v.string(),
  setupHash: v.string(),
  createdAt: v.number(),
});

export type SetupSnapshot = Infer<typeof setupSnapshotValidator>;

interface ThreadMachine {
  sandboxId?: string;
  sandboxDeletionClaim?: { attemptId: string; expiresAt: number };
}

export function isMissingSandbox(rawState?: string) {
  const state = rawState?.toLowerCase();
  return state === "deleted" || state === "destroyed" || state === "destroying";
}

export const requireThreadMachineAvailable = (thread: Pick<ThreadMachine, "sandboxDeletionClaim">) =>
  thread.sandboxDeletionClaim
    ? Effect.fail(new ClientError({ code: "THREAD_MACHINE_DELETING", message: "The thread machine is being deleted. Try again shortly." }))
    : Effect.void;

export function threadMachineTarget(thread: ThreadMachine) {
  return thread.sandboxId && !thread.sandboxDeletionClaim ? { sandboxId: thread.sandboxId } : undefined;
}

export function setupSnapshotStale(project: { setupSnapshot?: SetupSnapshot }, setupHash: string, now: number) {
  const snapshot = project.setupSnapshot;
  return !snapshot || snapshot.setupHash !== setupHash || now - snapshot.createdAt > SETUP_SNAPSHOT_MAX_AGE_MS;
}

export const deviceMachineContext = (name: string) =>
  `Machine: this thread works on ${name}, the user's own computer, in a Git worktree made for it. The worktree is on this thread's feature branch.`;

export const THREAD_MACHINE_CONTEXT = "Machine: this thread has its own VM. The repository's main checkout is on this thread's feature branch.";
