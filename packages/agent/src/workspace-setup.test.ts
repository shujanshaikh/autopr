import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, assert, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";

import { bashCommand } from "./sandbox/shell";
import { fakeSession } from "./test/sandboxes";
import { parseWorkspaceSetup, runWorkspaceSetup } from "./workspace-setup";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function sh(command: string, cwd: string) {
  const result = spawnSync("bash", ["-c", command], { cwd, encoding: "utf8" });
  return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, output: `${result.stdout}${result.stderr}`, timedOut: false };
}

function repo(setup?: string) {
  const root = mkdtempSync(join(tmpdir(), "autopr-setup-"));
  roots.push(root);
  const dir = join(root, "repo");
  mkdirSync(join(dir, ".autopr"), { recursive: true });
  sh("git init -q -b main && git -c user.email=t@t -c user.name=t commit -q --allow-empty -m init", dir);
  if (setup !== undefined) writeFileSync(join(dir, ".autopr/setup.sh"), setup);
  return { root, dir };
}

const setupIn = (workDir: string) => runWorkspaceSetup(fakeSession({
  run: async (command: string, options?: { cwd?: string }) => sh(bashCommand(command), options?.cwd ?? workDir),
} as never, { workDir }));

const count = (dir: string) => readFileSync(join(dir, "runs"), "utf8").trim().split("\n").length;

describe("runWorkspaceSetup", () => {
  it.effect("does nothing when the repository has no setup file", () => Effect.gen(function* () {
    const { dir } = repo();
    assert.deepStrictEqual(yield* setupIn(dir), { status: "none" });
  }));

  it.effect("keeps the artifacts directory out of Git even without a setup file", () => Effect.gen(function* () {
    const { dir } = repo();
    yield* setupIn(dir);
    mkdirSync(join(dir, ".autopr/artifacts/thread-1"));
    writeFileSync(join(dir, ".autopr/artifacts/thread-1/after.png"), "png");

    expect(sh("git status --porcelain --untracked-files=all", dir).stdout).toBe("");
    expect(sh("git add --all -- . && git diff --cached --name-only", dir).stdout).toBe("");
  }));

  it.effect("runs setup once per workspace and again when the script changes", () => Effect.gen(function* () {
    const { dir } = repo("echo run >> runs\n");

    assert.deepStrictEqual(yield* setupIn(dir), { status: "ready" });
    assert.deepStrictEqual(yield* setupIn(dir), { status: "ready" });
    expect(count(dir)).toBe(1);
    expect(sh("git status --porcelain", dir).stdout).not.toContain("autopr-setup");

    writeFileSync(join(dir, ".autopr/setup.sh"), "echo run >> runs\necho changed\n");
    assert.deepStrictEqual(yield* setupIn(dir), { status: "ready" });
    expect(count(dir)).toBe(2);
  }));

  it.effect("runs setup separately in each Git worktree", () => Effect.gen(function* () {
    const { root, dir } = repo("echo run >> runs\n");
    sh("git add .autopr && git -c user.email=t@t -c user.name=t commit -q -m setup", dir);
    yield* setupIn(dir);
    const worktree = join(root, "thread");
    sh(`git worktree add -q -b thread ${worktree}`, dir);

    assert.deepStrictEqual(yield* setupIn(worktree), { status: "ready" });
    assert.deepStrictEqual(yield* setupIn(worktree), { status: "ready" });
    expect(count(worktree)).toBe(1);
  }));

  it.effect("does not hold the setup lock for background processes the script leaves running", () => Effect.gen(function* () {
    const { dir } = repo("echo run >> runs\nsleep 5 &\n");
    yield* setupIn(dir);

    const startedAt = Date.now();
    assert.deepStrictEqual(yield* setupIn(dir), { status: "ready" });
    expect(Date.now() - startedAt).toBeLessThan(3_000);
    expect(count(dir)).toBe(1);
  }), 10_000);

  it.effect("reports a failed setup with its output and retries it next time", () => Effect.gen(function* () {
    const { dir } = repo("echo run >> runs\necho 'lockfile is out of date' >&2\nexit 3\n");

    const failed = yield* setupIn(dir);
    assert.strictEqual(failed.status, "failed");
    if (failed.status !== "failed") return;
    assert.strictEqual(failed.exitCode, 3);
    expect(failed.output).toContain("lockfile is out of date");
    expect(failed.logPath).toMatch(/\.git\/autopr-setup\.log$/);

    expect((yield* setupIn(dir)).status).toBe("failed");
    expect(count(dir)).toBe(2);
  }));
});

describe("parseWorkspaceSetup", () => {
  it("treats a command that could not run the setup as a failure", () => {
    assert.deepStrictEqual(
      parseWorkspaceSetup({ exitCode: 128, stdout: "", output: "fatal: not a git repository" }),
      { status: "failed", exitCode: 128, output: "fatal: not a git repository" },
    );
    expect(parseWorkspaceSetup({ exitCode: undefined, stdout: "", timedOut: true })).toMatchObject({ status: "failed", exitCode: 124 });
  });
});
