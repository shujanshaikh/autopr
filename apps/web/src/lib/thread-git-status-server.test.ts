import { vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";

import type { SandboxRepo } from "./sandbox-git-server";
import { readThreadBranchDiff } from "./thread-git-status-server";

function localRepo(path: string): SandboxRepo {
  const run = (command: string) => Effect.sync(() => {
    const result = spawnSync("bash", ["-c", command], { cwd: path, encoding: "utf8" });
    return { exitCode: result.status ?? 1, stdout: result.stdout, output: `${result.stdout}${result.stderr}` };
  });
  return {
    path,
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

describe("readThreadBranchDiff", () => {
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

  it.effect("returns no files when the branch matches its base", () => Effect.gen(function* () {
    const path = yield* tempRepo;
    writeFileSync(join(path, "file.txt"), "same\n");
    git(path, "add", ".");
    git(path, "commit", "-qm", "base");

    assert.deepStrictEqual(yield* readThreadBranchDiff(localRepo(path), "main"), []);
  }).pipe(Effect.scoped));
});
