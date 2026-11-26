import {
  isTemporaryThreadFeatureBranch,
  resolveThreadWorkspaceMode,
} from "@autopr/backend/convex/lib/threadWorktree";

export type PersistedThreadWorkspace = {
  workspaceMode: "checkout" | "worktree";
  baseBranch: string;
  featureBranch: string;
  worktreePath: string;
  headSha?: string;
  upstreamBranch?: string;
};

export type WorkspaceThread = {
  workspaceMode?: "checkout" | "worktree";
  baseBranch?: string;
  featureBranch?: string;
  worktreePath?: string;
  worktreeStatus?: "pending" | "provisioning" | "ready" | "failed" | "cleaned";
  headSha?: string;
  upstreamBranch?: string;
};

/**
 * Returns workspace coordinates that are already durable in Convex.
 *
 * Passive reads and resumed operations should use these coordinates instead of
 * calling the provisioning action again. A null result means that a worktree
 * still needs the explicit resolve/provision path.
 */
export function persistedThreadWorkspace(thread: WorkspaceThread): PersistedThreadWorkspace | null {
  const workspaceMode = resolveThreadWorkspaceMode(thread);

  if (workspaceMode === "worktree") {
    if (
      (thread.worktreeStatus !== undefined && thread.worktreeStatus !== "ready")
      || !thread.baseBranch
      || !thread.featureBranch
      || !thread.worktreePath
    ) {
      return null;
    }

    return {
      workspaceMode,
      baseBranch: thread.baseBranch,
      featureBranch: thread.featureBranch,
      worktreePath: thread.worktreePath,
      headSha: thread.headSha,
      upstreamBranch: thread.upstreamBranch,
    };
  }

  // Checkout-mode branches can change through the terminal or another Git
  // client, so cached Convex metadata is not authoritative. Returning null
  // sends callers through resolveThreadWorkspace's live Git inspection.
  return null;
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
