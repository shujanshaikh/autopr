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

import { turnSnapshotRefPrefix, type ThreadDiffCommit, type ThreadDiffScope, type ThreadDiffTurn } from "@autopr/shared/thread-diff";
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
        `diff --no-index --no-ext-diff --unified=3 -- /dev/null ${shellQuote(changedFile.path)}`,
        { allowFailure: true },
      )
    : yield* repo.git(`diff --no-ext-diff --unified=3 HEAD -- ${pathspec}`);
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

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const MAX_DIFF_COMMITS = 100;
const OMITTED_PATCH_MARKER = "~autopr-patch-omitted";
export const SECTION = "\0\0\x1e";
export const PRINT_SECTION = "printf '\\0\\0\\036'";
const MAX_DIFF_OUTPUT_LENGTH = 8_000_000;
const MAX_NAME_LIST_LENGTH = 2_000_000;
const PATCH_LIMIT_AWK = [
  "function flush(   i) {",
  "  if (n == 0) return",
  `  if (omitted) { print lines[0]; print "${OMITTED_PATCH_MARKER}" }`,
  "  else { for (i = 0; i < n; i++) print lines[i]; total += size }",
  "  n = 0; size = 0; omitted = 0",
  "}",
  "/^diff --git / { flush(); if ($0 != header && ++seen > files) done = 1; header = $0 }",
  "done { next }",
  "{ size += length($0) + 1 }",
  "!omitted && (size > max || total + size > budget) { omitted = 1; n = n > 0 ? 1 : 0 }",
  "!omitted || n == 0 { lines[n++] = $0 }",
  "END { flush() }",
].join("\n");

export type ThreadDiff = {
  files: ThreadGitFileDiff[];
  commits: ThreadDiffCommit[];
  turns: ThreadDiffTurn[];
};

export type ThreadDiffRead =
  | (ThreadDiff & { hash: string; unchanged?: undefined })
  | { hash: string; unchanged: true };

function diffRangeScript(scope: ThreadDiffScope) {
  switch (scope.kind) {
    case "branch":
      return ["from=$since"];
    case "uncommitted":
      return ["from=$(git rev-parse -q --verify HEAD || echo " + EMPTY_TREE + ")"];
    case "commit":
      return [
        `to=$(git rev-parse -q --verify ${shellQuote(`${scope.sha}^{commit}`)} || true)`,
        `if [ -z "$to" ]; then from=none; else from=$(git rev-parse -q --verify "$to^" || echo ${EMPTY_TREE}); fi`,
      ];
    case "turn":
      return [
        scope.id === "latest"
          ? "want=$(printf '%s\\n' \"$turns\" | tail -n 1 | cut -f 1)"
          : `want=${shellQuote(scope.id)}`,
        "from=$(printf '%s\\n' \"$turns\" | awk -F '\\t' -v w=\"$want\" 'w != \"\" && $1 == w { print $2 }')",
        "[ -n \"$from\" ] || from=none",
        "to=$(printf '%s\\n' \"$turns\" | awk -F '\\t' -v w=\"$want\" 'found { print $2; exit } $1 == w { found = 1 }')",
      ];
  }
}

export const resolveMergeBase = (baseBranch: string) =>
  `since=$(git merge-base ${shellQuote(`refs/remotes/origin/${baseBranch}`)} HEAD 2>/dev/null || git merge-base ${shellQuote(`refs/heads/${baseBranch}`)} HEAD 2>/dev/null || git rev-parse -q --verify HEAD || echo ${EMPTY_TREE})`;

export const runHashed = Effect.fnUntraced(function* (
  repo: SandboxRepo,
  body: readonly string[],
  options: { since?: string; failureMessage: string },
) {
  const result = yield* repo.run([
    "set -e",
    "set -o pipefail",
    "out=$(mktemp)",
    "trap 'rm -f \"$out\"' EXIT",
    "(",
    ...body.map((line) => `  ${line}`),
    ") > \"$out\"",
    "hash=$(git hash-object --no-filters \"$out\")",
    "printf '%s\\n' \"$hash\"",
    `[ "$hash" = ${shellQuote(options.since ?? "")} ] || cat "$out"`,
  ].join("\n"));
  if (result.exitCode !== 0) {
    return yield* new SandboxGitError({ message: repo.redact(result.output) || options.failureMessage });
  }
  const newline = result.stdout.indexOf("\n");
  const hash = result.stdout.slice(0, newline);
  return { hash, output: hash === options.since ? undefined : result.stdout.slice(newline + 1) };
});

export const readThreadDiff = Effect.fn("readThreadDiff")(function* (repo: SandboxRepo, options: {
  baseBranch: string;
  threadId: string;
  scope: ThreadDiffScope;
  since?: string;
}) {
  const turnsRef = turnSnapshotRefPrefix(options.threadId);
  const diff = (args: string) =>
    `git -c core.quotePath=false diff --no-ext-diff --no-renames ${args} "$from" "$to" --`;
  const body = [
    resolveMergeBase(options.baseBranch),
    `git log -z --format='%H%x1f%ct%x1f%<(200,trunc)%s' -n ${MAX_DIFF_COMMITS} "$since..HEAD" 2>/dev/null || true`,
    PRINT_SECTION,
    `turns=$(git for-each-ref --sort=refname --format='%(refname:lstrip=-1)%09%(objectname)%09%(contents:subject)' ${shellQuote(`${turnsRef}/`)})`,
    "printf '%s' \"$turns\"",
    PRINT_SECTION,
    "to=",
    ...diffRangeScript(options.scope),
    `[ "$from" != none ] || exit 0`,
    "if [ -z \"$to\" ]; then",
    "  dir=$(mktemp -d)",
    "  trap 'rm -rf \"$dir\"' EXIT",
    "  cp -p \"$(git rev-parse --git-path index)\" \"$dir/index\" 2>/dev/null || true",
    "  export GIT_ALTERNATE_OBJECT_DIRECTORIES=\"$(cd \"$(git rev-parse --git-path objects)\" && pwd)\"",
    "  export GIT_OBJECT_DIRECTORY=\"$dir/objects\"",
    "  mkdir \"$GIT_OBJECT_DIRECTORY\"",
    "  GIT_INDEX_FILE=\"$dir/index\" git add -A",
    "  to=$(GIT_INDEX_FILE=\"$dir/index\" git write-tree)",
    "fi",
    `${diff("--name-status -z")} | { head -c ${MAX_NAME_LIST_LENGTH}; cat >/dev/null; }`,
    PRINT_SECTION,
    `${diff("--unified=3")} | awk -v max=${MAX_FILE_DIFF_LENGTH} -v budget=${MAX_DIFF_OUTPUT_LENGTH} -v files=${MAX_PERSISTED_CHANGED_FILES} '${PATCH_LIMIT_AWK}'`,
  ];
  const { hash, output } = yield* runHashed(repo, body, { since: options.since, failureMessage: "Could not read the diff." });
  if (output === undefined) return { hash, unchanged: true } satisfies ThreadDiffRead;
  return { hash, ...parseThreadDiff(output) } satisfies ThreadDiffRead;
});

export function parseThreadDiff(stdout: string): ThreadDiff {
  const [commitsSection = "", turnsSection = "", namesSection = "", ...patchSections] = stdout.split(SECTION);
  const commits = commitsSection.split("\0").filter(Boolean).flatMap((record): ThreadDiffCommit[] => {
    const [sha = "", committedAt = "", subject = ""] = record.replace(/^\n/, "").split("\x1f");
    return sha ? [{ sha, subject: subject.trimEnd(), committedAt: Number(committedAt) * 1000 }] : [];
  });
  const turns = turnsSection.split("\n").filter(Boolean).flatMap((line): ThreadDiffTurn[] => {
    const [id = "", , label = ""] = line.split("\t");
    return id ? [{ id, label, startedAt: Number(id) }] : [];
  });

  const names = namesSection.split("\0").filter(Boolean);
  const patches: string[] = [];
  let previousHeader: string | undefined;
  for (const section of patchSections.join(SECTION).split(/^(?=diff --git )/m).filter(Boolean)) {
    const header = section.slice(0, section.indexOf("\n"));
    if (header === previousHeader) patches[patches.length - 1] += section;
    else patches.push(section);
    previousHeader = header;
  }
  const files: ThreadGitFileDiff[] = [];
  for (let index = 0; index + 1 < names.length && files.length < MAX_PERSISTED_CHANGED_FILES; index += 2) {
    const patch = patches[index / 2] ?? "";
    const patchOmitted = patch.includes(`\n${OMITTED_PATCH_MARKER}\n`);
    files.push({
      file: names[index + 1] ?? "",
      patch: patchOmitted ? "" : patch,
      patchOmitted,
      status: gitFileStatus(names[index] ?? ""),
    });
  }
  return { files, commits, turns };
}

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
