import { type Infer, v } from "convex/values";

export const workspaceModeValidator = v.union(v.literal("checkout"), v.literal("worktree"));
export const worktreeStatusValidator = v.union(
  v.literal("pending"),
  v.literal("provisioning"),
  v.literal("ready"),
  v.literal("failed"),
  v.literal("cleaned"),
);

export type ThreadWorkspaceMode = Infer<typeof workspaceModeValidator>;
export type WorktreeStatus = Infer<typeof worktreeStatusValidator>;

export const DEFAULT_THREAD_TITLE = "New thread";

export interface ThreadBranchMetadata {
  workspaceMode?: ThreadWorkspaceMode;
  baseBranch?: string;
  featureBranch?: string;
  worktreePath?: string;
}

export interface ProjectBranchMetadata {
  currentBranch?: string;
  repoBranch?: string;
  defaultBranch?: string;
}

export const MAX_BRANCH_LENGTH = 120;
const MAX_SLUG_LENGTH = 72;

function safeIdentifier(value: string, fallback: string) {
  const normalized = value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, "");

  return normalized || fallback;
}

function threadBranchSuffix(threadId: string) {
  return safeIdentifier(threadId, "thread").replace(/^thread-/, "").slice(-10) || "thread";
}

export function threadScopedBranch(branch: string, threadId: string) {
  const suffix = threadBranchSuffix(threadId);
  if (branch.endsWith(`-${suffix}`)) return branch;
  return `${branch.slice(0, MAX_BRANCH_LENGTH - suffix.length - 1).replace(/-+$/g, "")}-${suffix}`;
}

export function createThreadFeatureBranch(title: string, threadId: string) {
  const slug = safeIdentifier(title, "thread");
  const suffix = threadBranchSuffix(threadId);
  const availableSlugLength = Math.max(1, MAX_BRANCH_LENGTH - "autopr//-".length - suffix.length);
  const trimmedSlug = slug.slice(0, availableSlugLength).replace(/-+$/g, "") || "thread";
  return `autopr/${trimmedSlug}-${suffix}`;
}

export function isTemporaryThreadFeatureBranch(branch: string | undefined, threadId: string) {
  return branch === createThreadFeatureBranch(DEFAULT_THREAD_TITLE, threadId);
}

export function createSemanticFeatureBranch(value: string) {
  const withoutRefPrefix = value
    .trim()
    .replace(/^refs\/heads\//i, "")
    .replace(/^(?:autopr|feature|feat|fix|chore)\//i, "");
  const slug = safeIdentifier(withoutRefPrefix, "project-changes");
  const availableSlugLength = MAX_BRANCH_LENGTH - "autopr/".length;
  return `autopr/${slug.slice(0, availableSlugLength).replace(/-+$/g, "") || "project-changes"}`;
}

export function resolveAvailableThreadFeatureBranch(
  preferredBranch: string,
  existingBranches: readonly string[],
) {
  const existing = new Set(existingBranches.map((branch) => branch.trim().toLowerCase()));
  if (!existing.has(preferredBranch.toLowerCase())) return preferredBranch;

  for (let suffix = 2; suffix <= existing.size + 2; suffix += 1) {
    const suffixText = `-${suffix}`;
    const candidate = `${preferredBranch.slice(0, MAX_BRANCH_LENGTH - suffixText.length)
      .replace(/-+$/g, "")}${suffixText}`;
    if (!existing.has(candidate.toLowerCase())) return candidate;
  }

  throw new Error("Could not resolve an available feature branch name.");
}

export function parseGitRemoteHeadNames(output: string) {
  return output.split(/\r?\n/).flatMap((line) => {
    const match = line.trim().match(/^[0-9a-f]+\s+refs\/heads\/(.+)$/i);
    return match?.[1] ? [match[1]] : [];
  });
}

export function projectCheckedOutBranch(project: ProjectBranchMetadata) {
  return project.currentBranch ?? project.repoBranch ?? project.defaultBranch;
}

export function resolveThreadBaseBranch(
  thread: Pick<ThreadBranchMetadata, "baseBranch">,
  project: ProjectBranchMetadata,
) {
  return thread.baseBranch ?? projectCheckedOutBranch(project);
}

export function resolveThreadWorkspaceMode(
  thread: Pick<ThreadBranchMetadata, "workspaceMode" | "featureBranch" | "worktreePath">,
): ThreadWorkspaceMode {
  if (thread.workspaceMode) return thread.workspaceMode;

  return thread.featureBranch?.trim() || thread.worktreePath?.trim()
    ? "worktree"
    : "checkout";
}

export function threadUsesWorktree(
  thread: Pick<ThreadBranchMetadata, "workspaceMode" | "featureBranch" | "worktreePath">,
) {
  return resolveThreadWorkspaceMode(thread) === "worktree";
}

export function readyThreadWorktree(thread: ThreadBranchMetadata & {
  worktreeStatus?: WorktreeStatus;
  headSha?: string;
  upstreamBranch?: string;
  sandboxId?: string;
}) {
  const { baseBranch, featureBranch, worktreePath, headSha } = thread;
  if (thread.worktreeStatus !== "ready" || !thread.sandboxId || !baseBranch || !featureBranch || !worktreePath || !headSha) return null;
  return { baseBranch, featureBranch, worktreePath, headSha, upstreamBranch: thread.upstreamBranch };
}

export function assessWorktreeCleanup(statusPorcelain: string) {
  const hasUncommittedChanges = statusPorcelain.trim().length > 0;
  return {
    canRemoveWorktree: !hasUncommittedChanges,
    preserveBranch: true as const,
    reason: hasUncommittedChanges
      ? "The thread worktree has uncommitted changes. Commit or discard them before deleting the thread."
      : undefined,
  };
}
