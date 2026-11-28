import { ConvexError, type Infer, v } from "convex/values";

import type { SandboxRuntimeStatus } from "./sandboxStatus";
import { threadUsesWorktree, type ThreadBranchMetadata } from "./threadWorktree";

export const THREAD_MACHINE_IDLE_DELETE_MS = 14 * 24 * 60 * 60_000;
export const THREAD_MACHINE_DELETION_LEASE_MS = 15 * 60_000;
export const SETUP_SNAPSHOT_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

export const setupSnapshotValidator = v.object({
  snapshotId: v.string(),
  setupHash: v.string(),
  createdAt: v.number(),
});

export type SetupSnapshot = Infer<typeof setupSnapshotValidator>;

interface ProjectMachine {
  sandboxStatus: string;
  sandboxId?: string;
  sandboxRuntimeStatus?: SandboxRuntimeStatus;
  setupSnapshot?: SetupSnapshot;
}

interface ThreadMachine extends ThreadBranchMetadata {
  sandboxId?: string;
  sandboxRuntimeStatus?: SandboxRuntimeStatus;
  sandboxDeletionClaim?: { attemptId: string; expiresAt: number };
}

export function threadOwnsMachine(thread: ThreadBranchMetadata) {
  return threadUsesWorktree(thread);
}

export function isMissingSandbox(rawState?: string) {
  const state = rawState?.toLowerCase();
  return state === "deleted" || state === "destroyed" || state === "destroying";
}

export function requireThreadMachineAvailable(thread: Pick<ThreadMachine, "sandboxDeletionClaim">) {
  if (thread.sandboxDeletionClaim) {
    throw new ConvexError({ code: "THREAD_MACHINE_DELETING", message: "The thread machine is being deleted. Try again shortly." });
  }
}

export function threadMachineTarget(thread: ThreadMachine) {
  return thread.sandboxId && !thread.sandboxDeletionClaim ? { sandboxId: thread.sandboxId } : undefined;
}

export function threadSandboxTarget(project: ProjectMachine, thread: ThreadMachine) {
  if (threadOwnsMachine(thread)) return threadMachineTarget(thread);
  return project.sandboxStatus === "ready" && project.sandboxId ? { sandboxId: project.sandboxId } : undefined;
}

export function threadSandboxRuntimeStatus(project: ProjectMachine, thread: ThreadMachine) {
  return threadOwnsMachine(thread) ? thread.sandboxRuntimeStatus : project.sandboxRuntimeStatus;
}

export function setupSnapshotStale(project: ProjectMachine, setupHash: string, now: number) {
  const snapshot = project.setupSnapshot;
  return !snapshot || snapshot.setupHash !== setupHash || now - snapshot.createdAt > SETUP_SNAPSHOT_MAX_AGE_MS;
}

export function threadMachineContext(thread: ThreadBranchMetadata) {
  return threadOwnsMachine(thread)
    ? "Machine: this thread has its own VM. The repository's main checkout is on this thread's feature branch."
    : "Machine: this thread works in the project VM's main checkout, which other shared-machine threads also use.";
}
