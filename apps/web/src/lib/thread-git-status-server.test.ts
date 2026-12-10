import { vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Redacted } from "effect";

import { pullBranch, type SandboxRepo } from "./sandbox-git-server";
import { turnSnapshotCommand } from "@autopr/agent";
import type { ThreadDiffScope } from "@autopr/shared/thread-diff";

import { readThreadDiff, readThreadGitStatus } from "./thread-git-status-server";

function localRepo(path: string, usesOwnLogin = false): SandboxRepo {
  const run = (command: string) => Effect.sync(() => {
    const result = spawnSync("bash", ["-c", command], { cwd: path, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return { exitCode: result.status ?? 1, stdout: result.stdout, output: `${result.stdout}${result.stderr}` };
  });
  return {
    path,
    usesOwnLogin,
    run,
    git: (args) => run(`git ${args}`),
    withGitAuth: (_token, use) => use({}),
    redact: (output) => output,
  };
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8" });

const tempRepo = Effect.acquireRelease(
  Effect.sync(() => {
    const path = mkdtempSync(join(tmpdir(), "branch-diff-"));
    git(path, "init", "-q", "-b", "main");
    return path;
  }),
  (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
);

const readDiff = (path: string, scope: ThreadDiffScope = { kind: "branch" }) =>
  readThreadDiff(localRepo(path), { baseBranch: "main", threadId: "thread-1", scope });

const readThreadBranchDiff = (repo: SandboxRepo, baseBranch: string) =>
  Effect.map(readThreadDiff(repo, { baseBranch, threadId: "thread-1", scope: { kind: "branch" } }), (diff) => diff.files);

const snapshotTurn = (path: string, label: string, startedAt: number) => {
  const result = spawnSync("bash", ["-c", turnSnapshotCommand({ threadId: "thread-1", label }, startedAt)], { cwd: path, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
};

describe("readThreadDiff", () => {
  it.effect("lists committed, uncommitted, and untracked changes since the base branch without touching the index", () => Effect.gen(function* () {
    const path = yield* tempRepo;
    writeFileSync(join(path, "kept.txt"), "one\n");
    writeFileSync(join(path, "removed.txt"), "gone\n");
    git(path, "add", ".");
    git(path, "commit", "-qm", "base");
    git(path, "checkout", "-qb", "feature");
    writeFileSync(join(path, "kept.txt"), "one\ntwo\n");
    git(path, "rm", "-q", "removed.txt");
    git(path, "commit", "-qm", "feature");
    writeFileSync(join(path, "kept.txt"), "one\ntwo\nthree\n");
    mkdirSync(join(path, "new dir"));
    writeFileSync(join(path, "new dir", "added file.txt"), "hello\n");
    const statusBefore = git(path, "status", "--porcelain");

    const files = yield* readThreadBranchDiff(localRepo(path), "main");

    assert.deepStrictEqual(files.map(({ file, status }) => ({ file, status })), [
      { file: "kept.txt", status: "modified" },
      { file: "new dir/added file.txt", status: "added" },
      { file: "removed.txt", status: "deleted" },
    ]);
    assert.include(files[0]?.patch, "+two\n+three");
    assert.include(files[1]?.patch, "+hello");
    assert.include(files[2]?.patch, "-gone");
    assert.strictEqual(git(path, "status", "--porcelain"), statusBefore);
  }).pipe(Effect.scoped));

  it.effect("keeps both halves of a file that became a symlink on that file", () => Effect.gen(function* () {
    const path = yield* tempRepo;
    writeFileSync(join(path, "a.txt"), "regular\n");
    writeFileSync(join(path, "b.txt"), "before\n");
    git(path, "add", ".");
    git(path, "commit", "-qm", "base");
    git(path, "checkout", "-qb", "feature");
    rmSync(join(path, "a.txt"));
    symlinkSync("b.txt", join(path, "a.txt"));
    writeFileSync(join(path, "b.txt"), "after\n");

    const files = yield* readThreadBranchDiff(localRepo(path), "main");

    assert.deepStrictEqual(files.map(({ file }) => file), ["a.txt", "b.txt"]);
    assert.include(files[0]?.patch, "-regular");
    assert.include(files[0]?.patch, "+b.txt");
    assert.include(files[1]?.patch, "-before\n+after");
  }).pipe(Effect.scoped));

  it.effect("lists the branch's commits and scopes the diff to one of them", () => Effect.gen(function* () {
    const path = yield* tempRepo;
    writeFileSync(join(path, "a.txt"), "a\n");
    git(path, "add", ".");
    git(path, "commit", "-qm", "base");
    git(path, "checkout", "-qb", "feature");
    writeFileSync(join(path, "a.txt"), "a\nfirst\n");
    git(path, "commit", "-qam", "first change");
    writeFileSync(join(path, "b.txt"), "second\n");
    git(path, "add", ".");
    git(path, "commit", "-qm", "second change");
    writeFileSync(join(path, "a.txt"), "a\nfirst\ndirty\n");

    const branch = yield* readDiff(path);
    assert.deepStrictEqual(branch.commits.map((commit) => commit.subject), ["second change", "first change"]);

    const first = yield* readDiff(path, { kind: "commit", sha: branch.commits[1]?.sha ?? "" });
    assert.deepStrictEqual(first.files.map(({ file }) => file), ["a.txt"]);
    assert.include(first.files[0]?.patch, "+first");
    assert.notInclude(first.files[0]?.patch, "dirty");

    const uncommitted = yield* readDiff(path, { kind: "uncommitted" });
    assert.deepStrictEqual(uncommitted.files.map(({ file }) => file), ["a.txt"]);
    assert.include(uncommitted.files[0]?.patch, "+dirty");
    assert.notInclude(uncommitted.files[0]?.patch, "+first");
  }).pipe(Effect.scoped));

  it.effect("diffs each turn from its starting snapshot to the next turn, and the latest turn to the working tree", () => Effect.gen(function* () {
    const path = yield* tempRepo;
    writeFileSync(join(path, "a.txt"), "a\n");
    git(path, "add", ".");
    git(path, "commit", "-qm", "base");
    snapshotTurn(path, "Add the first\nfeature", 1_000);
    writeFileSync(join(path, "first.txt"), "one\n");
    snapshotTurn(path, "Fix the second", 2_000);
    writeFileSync(join(path, "a.txt"), "a\nchanged\n");
    const statusBefore = git(path, "status", "--porcelain");

    const latest = yield* readDiff(path, { kind: "turn", id: "latest" });
    assert.deepStrictEqual(latest.turns, [
      { id: "1000", label: "Add the first feature", startedAt: 1_000 },
      { id: "2000", label: "Fix the second", startedAt: 2_000 },
    ]);
    assert.deepStrictEqual(latest.files.map(({ file }) => file), ["a.txt"]);

    const first = yield* readDiff(path, { kind: "turn", id: "1000" });
    assert.deepStrictEqual(first.files.map(({ file, status }) => ({ file, status })), [{ file: "first.txt", status: "added" }]);
    assert.strictEqual(git(path, "status", "--porcelain"), statusBefore);
  }).pipe(Effect.scoped));

  it.effect("omits a file's patch past the size limit but keeps the rest of the diff", () => Effect.gen(function* () {
    const path = yield* tempRepo;
    writeFileSync(join(path, "small.txt"), "a\n");
    git(path, "add", ".");
    git(path, "commit", "-qm", "base");
    writeFileSync(join(path, "huge.txt"), "x".repeat(1_000).concat("\n").repeat(2_100));
    writeFileSync(join(path, "small.txt"), "b\n");

    const diff = yield* readDiff(path, { kind: "uncommitted" });
    assert.deepStrictEqual(diff.files.map(({ file, patchOmitted }) => ({ file, patchOmitted })), [
      { file: "huge.txt", patchOmitted: true },
      { file: "small.txt", patchOmitted: false },
    ]);
    assert.include(diff.files[1]?.patch, "+b");
  }).pipe(Effect.scoped));

  it.effect("fails instead of returning files without patches when git diff fails", () => Effect.gen(function* () {
    const path = yield* tempRepo;
    writeFileSync(join(path, "a.txt"), "a\n");
    git(path, "add", ".");
    git(path, "commit", "-qm", "base");
    writeFileSync(join(path, ".git", "info", "attributes"), "*.txt diff=broken\n");
    git(path, "config", "diff.broken.textconv", "false");
    writeFileSync(join(path, "a.txt"), "b\n");

    const error = yield* Effect.flip(readDiff(path, { kind: "uncommitted" }));
    assert.strictEqual(error._tag, "SandboxGitError");
  }).pipe(Effect.scoped));

  it.effect("snapshots and diffs a repository that has no index yet", () => Effect.gen(function* () {
    const path = yield* tempRepo;
    writeFileSync(join(path, "first.txt"), "one\n");
    snapshotTurn(path, "Start", 1_000);
    writeFileSync(join(path, "first.txt"), "two\n");

    const diff = yield* readDiff(path, { kind: "turn", id: "latest" });
    assert.deepStrictEqual(diff.files.map(({ file, status }) => ({ file, status })), [{ file: "first.txt", status: "modified" }]);
  }).pipe(Effect.scoped));

  it.effect("keeps file names with control bytes and caps long commit subjects", () => Effect.gen(function* () {
    const path = yield* tempRepo;
    writeFileSync(join(path, "a.txt"), "a\n");
    git(path, "add", ".");
    git(path, "commit", "-qm", "base");
    git(path, "checkout", "-qb", "feature");
    writeFileSync(join(path, "odd\x1ename.txt"), "odd\n");
    git(path, "add", ".");
    git(path, "commit", "-qm", "s".repeat(5_000));
    writeFileSync(join(path, "a.txt"), "b\n");

    const diff = yield* readDiff(path);
    assert.deepStrictEqual(diff.files.map(({ file }) => file), ["a.txt", "odd\x1ename.txt"]);
    assert.include(diff.files[1]?.patch, "+odd");
    assert.isAtMost(diff.commits[0]?.subject.length ?? 0, 200);
  }).pipe(Effect.scoped));
});

describe("a thread on a device", () => {
  it.effect("refreshes and pulls without changing the remote or the branches of the user's clone", () => Effect.gen(function* () {
    const origin = yield* tempRepo;
    writeFileSync(join(origin, "a.txt"), "a\n");
    git(origin, "add", ".");
    git(origin, "commit", "-qm", "base");
    git(origin, "branch", "deleted-later");
    git(origin, "branch", "autopr/note");
    const home = yield* tempRepo;
    const clone = join(home, "clone");
    const worktree = join(home, "worktree");
    git(home, "clone", "-q", origin, clone);
    git(clone, "worktree", "add", "-q", "--track", "-b", "autopr/note", worktree, "origin/autopr/note");
    git(origin, "branch", "-D", "deleted-later");
    git(origin, "checkout", "-q", "autopr/note");
    git(origin, "commit", "-q", "--allow-empty", "-m", "pushed elsewhere");

    const repo = localRepo(worktree, true);
    const status = yield* readThreadGitStatus(repo, {
      baseBranch: "main",
      repositoryUrl: "https://github.com/acme/widget.git",
      refreshRemote: true,
    });
    assert.strictEqual(status.remoteStatus, "available");
    assert.strictEqual(status.behindCount, 1);
    yield* pullBranch(repo, { branch: "autopr/note", githubToken: Redacted.make("unused") });

    assert.strictEqual(git(worktree, "log", "-1", "--format=%s").trim(), "pushed elsewhere");
    assert.strictEqual(git(clone, "remote", "get-url", "origin").trim(), origin);
    assert.include(git(clone, "branch", "-r"), "origin/deleted-later");
  }).pipe(Effect.scoped));
});
