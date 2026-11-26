import {
  isTemporaryThreadFeatureBranch,
  threadUsesWorktree,
  type ThreadBranchMetadata,
  type ThreadWorkspaceMode,
  type WorktreeStatus,
} from "@autopr/backend/convex/lib/threadWorktree";

export type PersistedThreadWorkspace = {
  workspaceMode: ThreadWorkspaceMode;
  baseBranch: string;
  featureBranch: string;
  worktreePath: string;
  headSha?: string;
  upstreamBranch?: string;
};

type WorkspaceThread = ThreadBranchMetadata & {
  worktreeStatus?: WorktreeStatus;
  headSha?: string;
  upstreamBranch?: string;
};

/**
 * Returns workspace coordinates that are already durable in Convex.
 *
 * Passive reads and resumed operations should use these coordinates instead of
 * calling the provisioning action again. A null result means that a worktree
 * still needs the explicit resolve/provision path. Unlike readyThreadWorktree,
 * this accepts legacy worktrees persisted without a status or head SHA.
 */
export function persistedThreadWorkspace(thread: WorkspaceThread): PersistedThreadWorkspace | null {
  // Checkout-mode branches can change through the terminal or another Git
  // client, so cached Convex metadata is not authoritative. Returning null
  // sends callers through resolveThreadWorkspace's live Git inspection.
  if (!threadUsesWorktree(thread)) return null;

  const { baseBranch, featureBranch, worktreePath } = thread;
  if (
    (thread.worktreeStatus !== undefined && thread.worktreeStatus !== "ready")
    || !baseBranch
    || !featureBranch
    || !worktreePath
  ) {
    return null;
  }

  return {
    workspaceMode: "worktree",
    baseBranch,
    featureBranch,
    worktreePath,
    headSha: thread.headSha,
    upstreamBranch: thread.upstreamBranch,
  };
}

/**
 * Metadata jobs may rename a provisional branch only after startup has
 * finished provisioning it. A null result means the caller should try later,
 * never start or join worktree provisioning itself.
 */
export function persistedTemporaryThreadWorkspace(thread: WorkspaceThread, threadId: string) {
  if (!isTemporaryThreadFeatureBranch(thread.featureBranch, threadId)) return null;
  return persistedThreadWorkspace(thread);
}
