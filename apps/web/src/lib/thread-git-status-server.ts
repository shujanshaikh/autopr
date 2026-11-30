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

import { Clock, Effect, Redacted, Schema } from "effect";

import { SandboxGitError, type SandboxRepo } from "#/lib/sandbox-git-server";

const MAX_PERSISTED_CHANGED_FILES = 500;
const MAX_FILE_DIFF_LENGTH = 2_000_000;

export function emptyThreadGitStatus(baseBranch: string, checkedAt: number): ThreadGitStatus {
  return {
    isRepo: false,
    detachedHead: false,
    baseBranch,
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
}

const readPorcelainStatus = (repo: SandboxRepo) =>
  Effect.map(
    repo.git("status --porcelain=v2 --branch -z --untracked-files=all"),
    (result) => parseGitStatusPorcelainV2(result.output),
  );

const optionalOutput = (repo: SandboxRepo, args: string) =>
  Effect.map(
    repo.git(args, { allowFailure: true }),
    (result) => result.exitCode === 0 ? result.output.trim() || undefined : undefined,
  );

export class ThreadGitFileNotChangedError extends Schema.TaggedError<ThreadGitFileNotChangedError>()(
  "ThreadGitFileNotChangedError",
  { file: Schema.String },
) {
  readonly code = "THREAD_GIT_FILE_NOT_CHANGED";

  override get message() {
    return `The file is no longer changed: ${this.file}`;
  }
}

export type ThreadGitFileDiff = {
  file: string;
  patch: string;
  patchOmitted: boolean;
  status: "added" | "deleted" | "modified";
};

export const readThreadGitFileDiff = Effect.fn("readThreadGitFileDiff")(function* (repo: SandboxRepo, file: string) {
  const parsed = yield* readPorcelainStatus(repo);
  const changedFile = parsed.changedFiles.find((candidate) => candidate.path === file);
  if (!changedFile) return yield* new ThreadGitFileNotChangedError({ file });

  const isUntracked = changedFile.indexStatus === "?" && changedFile.workingTreeStatus === "?";
  const pathspec = changedFile.originalPath
    ? `${shellQuote(changedFile.originalPath)} ${shellQuote(changedFile.path)}`
    : shellQuote(changedFile.path);
  const result = isUntracked
    ? yield* repo.git(
        `diff --no-index --no-ext-diff --unified=40 -- /dev/null ${shellQuote(changedFile.path)}`,
        { allowFailure: true },
      )
    : yield* repo.git(`diff --no-ext-diff --unified=40 HEAD -- ${pathspec}`);
  const patchOmitted = result.output.length > MAX_FILE_DIFF_LENGTH;
  const deleted = changedFile.indexStatus === "D" || changedFile.workingTreeStatus === "D";
  const added = isUntracked || changedFile.indexStatus === "A" || changedFile.workingTreeStatus === "A";

  return {
    file: changedFile.path,
    patch: patchOmitted ? "" : result.output,
    patchOmitted,
    status: deleted ? "deleted" : added ? "added" : "modified",
  } satisfies ThreadGitFileDiff;
});

const gitFileStatus = (code: string): ThreadGitFileDiff["status"] =>
  code === "A" ? "added" : code === "D" ? "deleted" : "modified";

export const readThreadBranchDiff = Effect.fn("readThreadBranchDiff")(function* (repo: SandboxRepo, baseBranch: string) {
  const remoteBaseRef = `refs/remotes/origin/${baseBranch}`;
  const baseRef = (yield* optionalOutput(repo, `rev-parse --verify --quiet ${shellQuote(remoteBaseRef)}`))
    ? remoteBaseRef
    : `refs/heads/${baseBranch}`;
  const since = (yield* optionalOutput(repo, `merge-base ${shellQuote(baseRef)} HEAD`)) ?? "HEAD";
  const diff = (args: string) =>
    `GIT_INDEX_FILE="$index" git -c core.quotePath=false diff --no-ext-diff --no-renames ${args} ${shellQuote(since)} --`;
  const result = yield* repo.run([
    "set -e",
    "index=$(mktemp)",
    "trap 'rm -f \"$index\"' EXIT",
    "cp \"$(git rev-parse --git-path index)\" \"$index\" 2>/dev/null || true",
    "GIT_INDEX_FILE=\"$index\" git add -A -N",
    diff("--name-status -z"),
    "printf '\\0'",
    diff("--unified=40"),
  ].join("\n"));
  if (result.exitCode !== 0) {
    return yield* new SandboxGitError({ message: repo.redact(result.output) || "Could not read the branch diff." });
  }

  const separator = result.stdout.startsWith("\0") ? 0 : result.stdout.indexOf("\0\0") + 1;
  const names = result.stdout.slice(0, separator).split("\0").filter(Boolean);
  const patches: string[] = [];
  let previousHeader: string | undefined;
  for (const section of result.stdout.slice(separator + 1).split(/^(?=diff --git )/m).filter(Boolean)) {
    const header = section.slice(0, section.indexOf("\n"));
    if (header === previousHeader) patches[patches.length - 1] += section;
    else patches.push(section);
    previousHeader = header;
  }
  const files: ThreadGitFileDiff[] = [];
  for (let index = 0; index + 1 < names.length && files.length < MAX_PERSISTED_CHANGED_FILES; index += 2) {
    const patch = patches[index / 2] ?? "";
    const patchOmitted = patch.length > MAX_FILE_DIFF_LENGTH;
    files.push({
      file: names[index + 1] ?? "",
      patch: patchOmitted ? "" : patch,
      patchOmitted,
      status: gitFileStatus(names[index] ?? ""),
    });
  }
  return files;
});

export const readThreadGitStatus = Effect.fn("readThreadGitStatus")(function* (repo: SandboxRepo, options: {
  baseBranch: string;
  repositoryUrl: string;
  refreshRemote: boolean;
  githubToken?: Redacted.Redacted<string>;
  pullRequest?: GithubPullRequestSummary;
}) {
  const checkedAt = yield* Clock.currentTimeMillis;
  const repoCheck = yield* repo.git("rev-parse --is-inside-work-tree", { allowFailure: true });

  if (repoCheck.exitCode !== 0 || repoCheck.output.trim() !== "true") {
    return emptyThreadGitStatus(options.baseBranch, checkedAt);
  }

  let [parsed, remotesOutput] = yield* Effect.all([
    readPorcelainStatus(repo),
    optionalOutput(repo, "remote"),
  ], { concurrency: "unbounded" });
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
    const refreshed = yield* Effect.result(Effect.gen(function* () {
      if (remote === "origin") {
        yield* repo.git(`remote set-url origin ${shellQuote(options.repositoryUrl)}`);
      }
      yield* repo.withGitAuth(options.githubToken, (env) =>
        repo.git(`fetch --prune ${shellQuote(remote)}`, { env }));
    }));
    remoteCheckedAt = yield* Clock.currentTimeMillis;
    if (refreshed._tag === "Success") {
      remoteStatus = "available";
      parsed = yield* readPorcelainStatus(repo);
    } else {
      remoteStatus = "unavailable";
      remoteError = {
        code: "GIT_REMOTE_FETCH_FAILED",
        message: repo.redact(refreshed.failure.message).slice(0, 500),
      };
    }
  }

  const numstat = yield* optionalOutput(repo, "diff --numstat HEAD --");
  const allChangedFiles = attachGitNumstat(parsed.changedFiles, parseGitNumstat(numstat ?? ""));
  const changedFiles = allChangedFiles.slice(0, MAX_PERSISTED_CHANGED_FILES);
  const hasUpstream = Boolean(parsed.upstream);
  const canUseRemoteRefs = remoteStatus !== "unavailable";
  const remoteHeadSha = hasUpstream && canUseRemoteRefs
    ? yield* optionalOutput(repo, "rev-parse --verify '@{upstream}'")
    : undefined;

  let aheadCount = parsed.aheadCount;
  let behindCount = parsed.behindCount;
  if (!hasUpstream || !canUseRemoteRefs) {
    aheadCount = null;
    behindCount = null;
  }

  const remoteBaseRef = remote ? `refs/remotes/${remote}/${options.baseBranch}` : undefined;
  const resolvedBaseRef = remoteBaseRef && canUseRemoteRefs && (yield* optionalOutput(repo, `rev-parse --verify ${shellQuote(remoteBaseRef)}`))
    ? remoteBaseRef
    : `refs/heads/${options.baseBranch}`;
  const aheadOfBaseRaw = remoteStatus === "unavailable"
    ? undefined
    : yield* optionalOutput(repo, `rev-list --count ${shellQuote(resolvedBaseRef)}..HEAD`);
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
  } satisfies ThreadGitStatus;
});
