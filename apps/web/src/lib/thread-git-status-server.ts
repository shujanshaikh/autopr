import "@tanstack/react-start/server-only";

import { shellQuote } from "@autopr/agent/sandbox";
import {
  attachGitNumstat,
  classifyGitStatus,
  parseGitNumstat,
  parseGitStatusPorcelainV2,
  type GithubPullRequestSummary,
  type ThreadGitStatus,
} from "@autopr/backend/convex/lib/gitStatus";

import type { SandboxRepo } from "#/lib/sandbox-git-server";

const MAX_PERSISTED_CHANGED_FILES = 500;
const MAX_FILE_DIFF_LENGTH = 2_000_000;

async function readPorcelainStatus(repo: SandboxRepo) {
  const result = await repo.git("status --porcelain=v2 --branch -z --untracked-files=all");
  return parseGitStatusPorcelainV2(result.output);
}

async function optionalOutput(repo: SandboxRepo, args: string) {
  const result = await repo.git(args, { allowFailure: true });
  return result.exitCode === 0 ? result.output.trim() || undefined : undefined;
}

export class ThreadGitFileNotChangedError extends Error {
  readonly code = "THREAD_GIT_FILE_NOT_CHANGED";

  constructor(file: string) {
    super(`The file is no longer changed: ${file}`);
    this.name = "ThreadGitFileNotChangedError";
  }
}

export type ThreadGitFileDiff = {
  file: string;
  patch: string;
  patchOmitted: boolean;
  status: "added" | "deleted" | "modified";
};

/** Reads a single, currently changed file without allowing arbitrary paths. */
export async function readThreadGitFileDiff(repo: SandboxRepo, file: string): Promise<ThreadGitFileDiff> {
  const parsed = await readPorcelainStatus(repo);
  const changedFile = parsed.changedFiles.find((candidate) => candidate.path === file);
  if (!changedFile) {
    throw new ThreadGitFileNotChangedError(file);
  }

  const isUntracked = changedFile.indexStatus === "?" && changedFile.workingTreeStatus === "?";
  const pathspec = changedFile.originalPath
    ? `${shellQuote(changedFile.originalPath)} ${shellQuote(changedFile.path)}`
    : shellQuote(changedFile.path);
  const result = isUntracked
    ? await repo.git(
        `diff --no-index --no-ext-diff --unified=40 -- /dev/null ${shellQuote(changedFile.path)}`,
        { allowFailure: true },
      )
    : await repo.git(`diff --no-ext-diff --unified=40 HEAD -- ${pathspec}`);
  const patchOmitted = result.output.length > MAX_FILE_DIFF_LENGTH;
  const deleted = changedFile.indexStatus === "D" || changedFile.workingTreeStatus === "D";
  const added = isUntracked || changedFile.indexStatus === "A" || changedFile.workingTreeStatus === "A";

  return {
    file: changedFile.path,
    patch: patchOmitted ? "" : result.output,
    patchOmitted,
    status: deleted ? "deleted" : added ? "added" : "modified",
  };
}

/** Reads one thread's authoritative worktree state, optionally fetching its remote first. */
export async function readThreadGitStatus(repo: SandboxRepo, options: {
  baseBranch: string;
  repositoryUrl: string;
  refreshRemote: boolean;
  githubToken?: string;
  pullRequest?: GithubPullRequestSummary;
}): Promise<ThreadGitStatus> {
  const checkedAt = Date.now();
  const repoCheck = await repo.git("rev-parse --is-inside-work-tree", { allowFailure: true });

  if (repoCheck.exitCode !== 0 || repoCheck.output.trim() !== "true") {
    const status: ThreadGitStatus = {
      isRepo: false,
      detachedHead: false,
      baseBranch: options.baseBranch,
      hasWorkingTreeChanges: false,
      changedFiles: [],
      changedFilesTruncated: false,
      hasRemote: false,
      hasUpstream: false,
      remoteStatus: "not_configured",
      aheadCount: null,
      behindCount: null,
      aheadOfBaseCount: null,
      diverged: null,
      kind: "not_repository",
      checkedAt,
    };
    return status;
  }

  let [parsed, remotesOutput] = await Promise.all([
    readPorcelainStatus(repo),
    optionalOutput(repo, "remote"),
  ]);
  const remotes = remotesOutput?.split(/\r?\n/).map((remote) => remote.trim()).filter(Boolean) ?? [];
  const upstreamRemote = parsed.upstream?.split("/")[0];
  const remote = upstreamRemote && remotes.includes(upstreamRemote)
    ? upstreamRemote
    : remotes.includes("origin") ? "origin" : remotes[0];
  const hasRemote = Boolean(remote);
  let remoteStatus: ThreadGitStatus["remoteStatus"] = hasRemote ? "not_requested" : "not_configured";
  let remoteError: ThreadGitStatus["remoteError"];
  let remoteCheckedAt: number | undefined;

  if (remote && options.refreshRemote) {
    try {
      if (remote === "origin") {
        await repo.git(`remote set-url origin ${shellQuote(options.repositoryUrl)}`);
      }
      await repo.withGitAuth(options.githubToken, (env) =>
        repo.git(`fetch --prune ${shellQuote(remote)}`, { env }));
      remoteStatus = "available";
      remoteCheckedAt = Date.now();
      parsed = await readPorcelainStatus(repo);
    } catch (error) {
      remoteStatus = "unavailable";
      remoteCheckedAt = Date.now();
      remoteError = {
        code: "GIT_REMOTE_FETCH_FAILED",
        message: repo.redact(error instanceof Error ? error.message : "Could not refresh the Git remote.").slice(0, 500),
      };
    }
  }

  const numstat = await optionalOutput(repo, "diff --numstat HEAD --");
  const allChangedFiles = attachGitNumstat(parsed.changedFiles, parseGitNumstat(numstat ?? ""));
  const changedFiles = allChangedFiles.slice(0, MAX_PERSISTED_CHANGED_FILES);
  const hasUpstream = Boolean(parsed.upstream);
  const canUseRemoteRefs = remoteStatus !== "unavailable";
  const remoteHeadSha = hasUpstream && canUseRemoteRefs
    ? await optionalOutput(repo, "rev-parse --verify '@{upstream}'")
    : undefined;

  let aheadCount = parsed.aheadCount;
  let behindCount = parsed.behindCount;
  if (!hasUpstream || !canUseRemoteRefs) {
    aheadCount = null;
    behindCount = null;
  }

  const remoteBaseRef = remote ? `refs/remotes/${remote}/${options.baseBranch}` : undefined;
  const resolvedBaseRef = remoteBaseRef && canUseRemoteRefs && await optionalOutput(repo, `rev-parse --verify ${shellQuote(remoteBaseRef)}`)
    ? remoteBaseRef
    : `refs/heads/${options.baseBranch}`;
  const aheadOfBaseRaw = remoteStatus === "unavailable"
    ? undefined
    : await optionalOutput(repo, `rev-list --count ${shellQuote(resolvedBaseRef)}..HEAD`);
  const aheadOfBaseCount = aheadOfBaseRaw !== undefined && /^\d+$/.test(aheadOfBaseRaw)
    ? Number(aheadOfBaseRaw)
    : null;
  const diverged = aheadCount === null || behindCount === null
    ? null
    : aheadCount > 0 && behindCount > 0;

  const statusWithoutKind = {
    isRepo: true,
    currentBranch: parsed.currentBranch,
    detachedHead: parsed.detachedHead,
    baseBranch: options.baseBranch,
    hasWorkingTreeChanges: allChangedFiles.length > 0,
    changedFiles,
    changedFilesTruncated: allChangedFiles.length > changedFiles.length,
    hasRemote,
    hasUpstream,
    remoteStatus,
    remoteError,
    aheadCount,
    behindCount,
    aheadOfBaseCount,
    diverged,
    localHeadSha: parsed.localHeadSha,
    remoteHeadSha,
    pullRequest: options.pullRequest,
    checkedAt,
    remoteCheckedAt,
  } satisfies Omit<ThreadGitStatus, "kind">;

  return {
    ...statusWithoutKind,
    kind: classifyGitStatus(statusWithoutKind),
  };
}
