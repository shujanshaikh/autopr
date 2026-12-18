import "@tanstack/react-start/server-only";

import { shellQuote } from "@autopr/agent/sandbox";
import { Effect } from "effect";

import { ApiError } from "#/lib/api-route-server";
import { SandboxGitError, type SandboxRepo } from "#/lib/sandbox-git-server";
import { PRINT_SECTION, resolveMergeBase, runHashed, SECTION } from "#/lib/thread-git-status-server";

const MAX_FILES = 50_000;
const MAX_IGNORED = 5_000;
const MAX_FILE_BYTES = 1_000_000;
const BINARY_SNIFF_BYTES = 8_000;
const NOT_A_FILE_EXIT_CODE = 44;

export type ThreadFiles = {
  files: string[];
  unloadedDirectories: string[];
  ignored: string[];
  changes: { path: string; status: "added" | "modified" }[];
  truncated: boolean;
};

export type ThreadFilesRead =
  | (ThreadFiles & { hash: string; unchanged?: undefined })
  | { hash: string; unchanged: true };

export type ThreadFileContent =
  | { kind: "text"; content: string; size: number; truncated: boolean }
  | { kind: "binary"; size: number };

const limit = (count: number) => `{ head -z -n ${count}; cat >/dev/null; }`;
const records = (section: string) => section.split("\0").filter(Boolean);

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
    "git diff --no-ext-diff --no-renames --diff-filter=d --name-status -z \"$since\" --",
  ], { since: options.since, failureMessage: "Could not read the project files." });
  if (output === undefined) return { hash, unchanged: true } satisfies ThreadFilesRead;
  const [tracked = [], untracked = [], deleted = [], submodules = [], ignoredEntries = [], changed = []] =
    output.split(SECTION).map(records);
  const missing = new Set(deleted);
  const submodulePaths = new Set(submodules);
  const present = [...new Set([...tracked, ...untracked])]
    .filter((path) => !missing.has(path))
    .map((path) => submodulePaths.has(path) ? `${path}/` : path);
  const files = present.filter((path) => !path.endsWith("/"));
  let ignoredFolder = "/";
  const ignored = ignoredEntries.filter((path) => {
    if (path.startsWith(ignoredFolder)) return false;
    if (path.endsWith("/")) ignoredFolder = path;
    return true;
  });
  return {
    hash,
    files: [...files.slice(0, MAX_FILES), ...ignored.filter((path) => !path.endsWith("/"))],
    unloadedDirectories: [...present, ...ignored].filter((path) => path.endsWith("/")),
    ignored,
    changes: [
      ...changed.flatMap((path, index) =>
        index % 2 ? [{ path, status: changed[index - 1] === "A" ? "added" as const : "modified" as const }] : []),
      ...untracked.map((path) => ({ path, status: "added" as const })),
    ],
    truncated: files.length > MAX_FILES,
  } satisfies ThreadFilesRead;
});

export const readThreadDirectory = Effect.fn("readThreadDirectory")(function* (repo: SandboxRepo, directory: string) {
  const result = yield* repo.run([
    "set -o pipefail",
    `find ${shellQuote(`./${directory}`)} -mindepth 1 -maxdepth 1 ! -name .git -printf '%Y%f\\0' | ${limit(MAX_IGNORED)}`,
  ].join("\n"));
  if (result.exitCode !== 0) {
    return yield* new SandboxGitError({ message: repo.redact(result.output) || "Could not read the folder." });
  }
  return records(result.stdout).map((entry) => `${directory}${entry.slice(1)}${entry.startsWith("d") ? "/" : ""}`);
});

export const readThreadFile = Effect.fn("readThreadFile")(function* (repo: SandboxRepo, path: string) {
  const result = yield* repo.run([
    "set -e",
    `file=${shellQuote(`./${path}`)}`,
    `[ -f "$file" ] || exit ${NOT_A_FILE_EXIT_CODE}`,
    "stat -Lc %s \"$file\"",
    `if [ "$(head -c ${BINARY_SNIFF_BYTES} "$file" | LC_ALL=C tr -dc '\\000' | wc -c)" -gt 0 ]; then echo binary; exit 0; fi`,
    "echo text",
    `head -c ${MAX_FILE_BYTES} "$file"`,
  ].join("\n"));
  if (result.exitCode === NOT_A_FILE_EXIT_CODE) {
    return yield* new ApiError({ status: 404, code: "THREAD_FILE_NOT_FOUND", message: "There is no file at this path." });
  }
  if (result.exitCode !== 0) {
    return yield* new SandboxGitError({ message: repo.redact(result.output) || "Could not read the file." });
  }
  const sizeEnd = result.stdout.indexOf("\n");
  const kindEnd = result.stdout.indexOf("\n", sizeEnd + 1);
  const size = Number(result.stdout.slice(0, sizeEnd));
  if (result.stdout.slice(sizeEnd + 1, kindEnd) === "binary") return { kind: "binary", size } satisfies ThreadFileContent;
  return { kind: "text", content: result.stdout.slice(kindEnd + 1), size, truncated: size > MAX_FILE_BYTES } satisfies ThreadFileContent;
});
