import { resolvedSandboxProvider, type SandboxProvider } from "@autopr/config/sandbox-providers";
import { ConvexError, type Infer, v } from "convex/values";

import { sandboxProviderValidator, type SandboxRuntimeStatus } from "./sandboxProvider";
import { threadUsesWorktree, type ThreadBranchMetadata } from "./threadWorktree";

export const THREAD_MACHINE_IDLE_DELETE_MS = 14 * 24 * 60 * 60_000;
export const THREAD_MACHINE_IDLE_DELETE_MINUTES = THREAD_MACHINE_IDLE_DELETE_MS / 60_000;
export const SETUP_SNAPSHOT_CHECK_INTERVAL_MS = 60 * 60_000;
export const SETUP_SNAPSHOT_BUILD_LEASE_MS = 15 * 60_000;
export const BASE_MACHINE_LEASE_MS = 10 * 60_000;
export const THREAD_MACHINE_DELETION_LEASE_MS = 15 * 60_000;
export const THREAD_MACHINE_SYNC_LEASE_MS = 2 * 60_000;

export const threadSandboxSourceValidator = v.union(v.literal("snapshot"), v.literal("fork"));
export const threadSandboxSyncValidator = v.union(v.literal("base"), v.literal("restore"));

export const setupSnapshotValidator = v.object({
  snapshotId: v.string(),
  provider: sandboxProviderValidator,
  setupHash: v.string(),
  baseBranch: v.string(),
  baseSha: v.string(),
  createdAt: v.number(),
});

export const threadMachineBindingValidator = v.object({
  sandboxId: v.string(),
  sandboxProvider: sandboxProviderValidator,
  sandboxSource: threadSandboxSourceValidator,
  sandboxSync: threadSandboxSyncValidator,
});

export type ThreadMachineBinding = Infer<typeof threadMachineBindingValidator>;
export type ThreadSandboxSource = Infer<typeof threadSandboxSourceValidator>;
export type SetupSnapshot = Infer<typeof setupSnapshotValidator>;

interface ProjectMachine {
  sandboxStatus: string;
  sandboxId?: string;
  sandboxProvider?: SandboxProvider;
  sandboxRuntimeStatus?: SandboxRuntimeStatus;
  setupSnapshot?: SetupSnapshot;
}

interface ThreadMachine extends ThreadBranchMetadata {
  sandboxSource?: ThreadSandboxSource;
  sandboxId?: string;
  sandboxProvider?: SandboxProvider;
  sandboxRuntimeStatus?: SandboxRuntimeStatus;
  sandboxSync?: "base" | "restore";
  sandboxDeletionClaim?: { attemptId: string; expiresAt: number };
}

export function setupSnapshotBuilding(project: { setupSnapshotBuild?: { startedAt: number } }, now: number) {
  return project.setupSnapshotBuild !== undefined && now - project.setupSnapshotBuild.startedAt < SETUP_SNAPSHOT_BUILD_LEASE_MS;
}

export function requireBaseMachineAvailable(project: { setupSnapshotBuild?: { startedAt: number } }, now: number) {
  if (setupSnapshotBuilding(project, now)) {
    throw new ConvexError({
      code: "PROJECT_SETUP_SNAPSHOT_BUILDING",
      message: "The project machine is building a setup snapshot. Try again shortly.",
    });
  }
}

export function threadOwnsMachine(thread: Pick<ThreadMachine, "sandboxSource">) {
  return thread.sandboxSource !== undefined;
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

export function threadSandboxTarget(project: ProjectMachine, thread: ThreadMachine) {
  if (threadOwnsMachine(thread)) {
    return thread.sandboxId && !thread.sandboxDeletionClaim
      ? { sandboxId: thread.sandboxId, sandboxProvider: resolvedSandboxProvider(thread.sandboxProvider ?? project.sandboxProvider) }
      : undefined;
  }
  return project.sandboxStatus === "ready" && project.sandboxId
    ? { sandboxId: project.sandboxId, sandboxProvider: resolvedSandboxProvider(project.sandboxProvider) }
    : undefined;
}

export function threadMachineRestoring(thread: Pick<ThreadMachine, "sandboxSync">) {
  return thread.sandboxSync === "restore";
}

export function threadSandboxRuntimeStatus(project: ProjectMachine, thread: ThreadMachine) {
  return threadOwnsMachine(thread) ? thread.sandboxRuntimeStatus : project.sandboxRuntimeStatus;
}

export function usableSetupSnapshot(project: ProjectMachine) {
  const snapshot = project.setupSnapshot;
  return snapshot && snapshot.provider === resolvedSandboxProvider(project.sandboxProvider) ? snapshot : undefined;
}

export function threadMachineContext(thread: ThreadMachine) {
  if (thread.sandboxSource === "snapshot") {
    return "Machine: this thread has its own VM, booted from the project's post-setup snapshot. The repository's main checkout is on this thread's feature branch.";
  }
  if (thread.sandboxSource === "fork") {
    return "Machine: this thread has its own VM, forked from the project's base VM because no setup snapshot was ready. The repository's main checkout is on this thread's feature branch.";
  }
  return threadUsesWorktree(thread)
    ? "Machine: this thread shares the project's VM with other threads and works in its own git worktree, because no setup snapshot or fork was available."
    : "Machine: this thread works in the project VM's main checkout, which other checkout threads share.";
}
