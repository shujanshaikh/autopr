import { type Infer, v } from "convex/values";
import { Effect } from "effect";

import { ClientError } from "./errors";
import type { SandboxRetentionDays } from "./userPreferences";

const DAY_MS = 24 * 60 * 60_000;

export const LONGEST_SANDBOX_RETENTION_DAYS = 30 satisfies SandboxRetentionDays;
export const SHORTER_SANDBOX_RETENTION_DAYS = [7, 14] as const satisfies readonly SandboxRetentionDays[];
export const THREAD_MACHINE_DELETION_LEASE_MS = 15 * 60_000;
export const SETUP_SNAPSHOT_MAX_AGE_MS = 7 * DAY_MS;

export const sandboxIdleSince = (now: number, days: SandboxRetentionDays) => now - days * DAY_MS;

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

export const THREAD_MACHINE_CONTEXT = "Machine: this thread has its own VM. The repository's main checkout is on this thread's feature branch.";
