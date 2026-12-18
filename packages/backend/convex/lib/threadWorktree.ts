import { type Infer, v } from "convex/values";

import type { BranchNaming } from "./userPreferences";

export const workspaceModeValidator = v.union(v.literal("checkout"), v.literal("worktree"));

export const threadForkValidator = v.object({
  threadId: v.string(),
  messageId: v.string(),
  repliedAt: v.number(),
  laterTurns: v.boolean(),
  branch: v.optional(v.string()),
});

export const awaitsForkedMachine = (thread: { forkedFrom?: Infer<typeof threadForkValidator>; headSha?: string }) =>
  thread.headSha ? undefined : thread.forkedFrom;

export const worktreeStatusValidator = v.union(
  v.literal("pending"),
  v.literal("provisioning"),
  v.literal("ready"),
  v.literal("failed"),
  v.literal("cleaned"),
);

export type WorktreeStatus = Infer<typeof worktreeStatusValidator>;

export const DEFAULT_THREAD_TITLE = "New thread";

export interface ThreadBranchMetadata {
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

export const SEMANTIC_BRANCH_PREFIXES = ["feat", "fix", "refactor", "perf", "docs", "test", "chore", "build", "ci", "style"] as const;
const FALLBACK_BRANCH_SLUG = "project-changes";

function prefixedBranch(prefix: string, words: readonly string[]) {
  const slug = safeIdentifier(words.join("-"), FALLBACK_BRANCH_SLUG);
  return `${prefix}/${slug.slice(0, MAX_BRANCH_LENGTH - prefix.length - 1).replace(/-+$/g, "") || FALLBACK_BRANCH_SLUG}`;
}

export function createGeneratedFeatureBranch(value: string, naming: BranchNaming) {
  const parts = value.trim().replace(/^refs\/heads\//i, "").split("/").map((part) => part.trim()).filter(Boolean);
  const [first = "", ...rest] = parts;
  if (naming === "semantic") {
    const prefix = SEMANTIC_BRANCH_PREFIXES.find((candidate) => candidate === first.toLowerCase());
    return prefix && rest.length > 0 ? prefixedBranch(prefix, rest) : prefixedBranch("feat", parts);
  }
  if (naming === "custom") {
    const branch = parts.map((part) => safeIdentifier(part, "")).filter(Boolean).join("/").slice(0, MAX_BRANCH_LENGTH).replace(/[-/]+$/g, "");
    if (branch) return branch;
  }
  return prefixedBranch("autopr", rest.length > 0 && /^(?:autopr|feature|feat|fix|chore)$/i.test(first) ? rest : parts);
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
