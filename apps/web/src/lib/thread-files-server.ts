import "@tanstack/react-start/server-only";

import { shellQuote } from "@autopr/agent/sandbox";
import { Effect, Schema } from "effect";

import { SandboxGitError, type SandboxRepo } from "#/lib/sandbox-git-server";
import { PRINT_SECTION, resolveMergeBase, runHashed, SECTION } from "#/lib/thread-git-status-server";

const MAX_FILES = 50_000;
const MAX_IGNORED = 5_000;
const MAX_CHANGES = 5_000;
const MAX_FILE_BYTES = 1_000_000;
const BINARY_SNIFF_BYTES = 8_000;
const MISSING_EXIT_CODE = 44;
const WRONG_KIND_EXIT_CODE = 45;

export type ThreadFileChange = { path: string; status: "added" | "modified" };

export type ThreadFiles = {
  files: string[];
  unloadedDirectories: string[];
  ignored: string[];
  changes: ThreadFileChange[];
  truncated: boolean;
};

export type ThreadFilesRead =
  | (ThreadFiles & { hash: string; unchanged?: undefined })
  | { hash: string; unchanged: true };

export type ThreadDirectory = { paths: string[]; truncated: boolean };

export type ThreadFileContent =
  | { kind: "text"; content: string; size: number; truncated: boolean }
  | { kind: "binary"; size: number };

export class ThreadFileUnavailableError extends Schema.TaggedError<ThreadFileUnavailableError>()("ThreadFileUnavailableError", {
  code: Schema.Literals(["THREAD_FILE_NOT_FOUND", "THREAD_FILE_NOT_READABLE"]),
  message: Schema.String,
}) {}

export function isRepoRelativePath(path: string) {
  return path.length > 0
    && path.length <= 4_000
    && !path.includes("\0")
    && !path.startsWith("/")
    && !path.split("/").includes("..");
}

const limit = (count: number) => `{ head -z -n ${count}; cat >/dev/null; }`;
const records = (section = "") => section.split("\0").filter(Boolean);

export const readThreadFiles = Effect.fn("readThreadFiles")(function* (repo: SandboxRepo, options: {
  baseBranch: string;
  since?: string;
}) {
  const { hash, output } = yield* runHashed(repo, [
    "export GIT_OPTIONAL_LOCKS=0",
    resolveMergeBase(options.baseBranch),
    `git ls-files -z --cached | ${limit(MAX_FILES + 1)}`,
    PRINT_SECTION,
    `git ls-files -z --others --exclude-standard | ${limit(MAX_FILES + 1)}`,
    PRINT_SECTION,
    "git ls-files -z --deleted",
    PRINT_SECTION,
    "git ls-files -z --stage | { grep -z '^160000 ' || true; } | cut -z -f 2-",
    PRINT_SECTION,
    `git ls-files -z --others --ignored --exclude-standard --directory | ${limit(MAX_IGNORED)}`,
    PRINT_SECTION,
    `git diff --no-ext-diff --no-renames --name-status -z "$since" -- | ${limit(MAX_CHANGES * 2)}`,
  ], { since: options.since, failureMessage: "Could not read the project files." });
  if (output === undefined) return { hash, unchanged: true } satisfies ThreadFilesRead;
  return { hash, ...parseThreadFiles(output) } satisfies ThreadFilesRead;
});

export function parseThreadFiles(output: string): ThreadFiles {
  const [tracked, untracked, deleted, submodules, ignoredEntries, changeRecords] = output.split(SECTION).map(records);
  const missing = new Set(deleted);
  const submodulePaths = new Set(submodules);
  const listed = new Set([...(tracked ?? []), ...(untracked ?? [])]);
  const present = [...listed].filter((path) => !missing.has(path) && !submodulePaths.has(path) && !path.endsWith("/"));
  const files = present.slice(0, MAX_FILES);
  const nestedRepositories = [
    ...[...submodulePaths].filter((path) => !missing.has(path)).map((path) => `${path}/`),
    ...(untracked ?? []).filter((path) => path.endsWith("/")),
  ];

  const changes = new Map<string, ThreadFileChange>();
  for (let index = 0; index + 1 < (changeRecords?.length ?? 0); index += 2) {
    const path = changeRecords?.[index + 1] ?? "";
    const status = changeRecords?.[index];
    if (status !== "D") changes.set(path, { path, status: status === "A" ? "added" : "modified" });
  }
  for (const path of untracked ?? []) changes.set(path, { path, status: "added" });

  const ignored = ignoredEntries ?? [];
  const populated = new Set<string>();
  for (const path of files) {
    for (let slash = path.lastIndexOf("/"); slash > 0; slash = path.lastIndexOf("/", slash - 1)) {
      const directory = path.slice(0, slash + 1);
      if (populated.has(directory)) break;
      populated.add(directory);
    }
  }
  return {
    files: [...files, ...ignored.filter((path) => !path.endsWith("/"))],
    unloadedDirectories: [...nestedRepositories, ...ignored.filter((path) => path.endsWith("/"))]
      .filter((directory) => !populated.has(directory)),
    ignored,
    changes: [...changes.values()].slice(0, MAX_CHANGES),
    truncated: (tracked?.length ?? 0) > MAX_FILES || present.length > MAX_FILES,
  };
}

const unavailable = (exitCode: number, kind: "file" | "folder") => {
  if (exitCode === MISSING_EXIT_CODE) {
    return new ThreadFileUnavailableError({ code: "THREAD_FILE_NOT_FOUND", message: `This ${kind} no longer exists.` });
  }
  if (exitCode === WRONG_KIND_EXIT_CODE) {
    return new ThreadFileUnavailableError({ code: "THREAD_FILE_NOT_READABLE", message: `This is not a ${kind}.` });
  }
  return undefined;
};

export const readThreadDirectory = Effect.fn("readThreadDirectory")(function* (repo: SandboxRepo, directory: string) {
  const path = directory.endsWith("/") ? directory : `${directory}/`;
  const result = yield* repo.run([
    "set -o pipefail",
    `dir=${shellQuote(`./${path}`)}`,
    `[ -e "$dir" ] || exit ${MISSING_EXIT_CODE}`,
    `[ -d "$dir" ] || exit ${WRONG_KIND_EXIT_CODE}`,
    `find "$dir" -mindepth 1 -maxdepth 1 ! -name .git -printf '%Y%f\\0' | ${limit(MAX_IGNORED + 1)}`,
  ].join("\n"));
  if (result.exitCode !== 0) {
    return yield* unavailable(result.exitCode, "folder")
      ?? new SandboxGitError({ message: repo.redact(result.output) || "Could not read the folder." });
  }
  const entries = records(result.stdout);
  return {
    paths: entries.slice(0, MAX_IGNORED).map((entry) => `${path}${entry.slice(1)}${entry.startsWith("d") ? "/" : ""}`),
    truncated: entries.length > MAX_IGNORED,
  } satisfies ThreadDirectory;
});

export const readThreadFile = Effect.fn("readThreadFile")(function* (repo: SandboxRepo, path: string) {
  const result = yield* repo.run([
    "set -e",
    `file=${shellQuote(`./${path}`)}`,
    `[ -e "$file" ] || exit ${MISSING_EXIT_CODE}`,
    `[ -f "$file" ] || exit ${WRONG_KIND_EXIT_CODE}`,
    "stat -Lc %s \"$file\"",
    `if [ "$(head -c ${BINARY_SNIFF_BYTES} "$file" | LC_ALL=C tr -dc '\\000' | wc -c)" -gt 0 ]; then echo binary; exit 0; fi`,
    "echo text",
    `head -c ${MAX_FILE_BYTES} "$file"`,
  ].join("\n"));
  if (result.exitCode !== 0) {
    return yield* unavailable(result.exitCode, "file")
      ?? new SandboxGitError({ message: repo.redact(result.output) || "Could not read the file." });
  }
  const sizeEnd = result.stdout.indexOf("\n");
  const kindEnd = result.stdout.indexOf("\n", sizeEnd + 1);
  const size = Number(result.stdout.slice(0, sizeEnd));
  if (result.stdout.slice(sizeEnd + 1, kindEnd) === "binary") return { kind: "binary", size } satisfies ThreadFileContent;
  const content = result.stdout.slice(kindEnd + 1);
  const truncated = size > MAX_FILE_BYTES;
  const lastLineEnd = content.lastIndexOf("\n") + 1;
  return {
    kind: "text",
    content: truncated && lastLineEnd > 0 ? content.slice(0, lastLineEnd) : content,
    size,
    truncated,
  } satisfies ThreadFileContent;
});
