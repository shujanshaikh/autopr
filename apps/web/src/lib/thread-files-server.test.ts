import { vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));

import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assert, describe, it } from "@effect/vitest";
import { Effect } from "effect";

import type { SandboxRepo } from "./sandbox-git-server";
import { readThreadDirectory, readThreadFile, readThreadFiles } from "./thread-files-server";

function localRepo(path: string): SandboxRepo {
  const run = (command: string) => Effect.sync(() => {
    const result = spawnSync("bash", ["-c", command], { cwd: path, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return { exitCode: result.status ?? 1, stdout: result.stdout, output: `${result.stdout}${result.stderr}` };
  });
  return {
    path,
    run,
    git: (args) => run(`git ${args}`),
    withGitAuth: (_token, use) => use({}),
    script: () => Effect.die(new Error("script is not faked.")),
    redact: (output) => output,
  };
}

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8" });

const write = (root: string, path: string, contents: string | Uint8Array = "x\n") => {
  mkdirSync(join(root, path, ".."), { recursive: true });
  writeFileSync(join(root, path), contents);
};

const tempRepo = Effect.acquireRelease(
  Effect.sync(() => {
    const path = mkdtempSync(join(tmpdir(), "thread-files-"));
    git(path, "init", "-q", "-b", "main");
    return path;
  }),
  (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
);

const projectRepo = Effect.map(tempRepo, (path) => {
  write(path, ".gitignore", "node_modules\n*.log\n");
  write(path, "src/kept.ts");
  write(path, "src/edited.ts");
  write(path, "src/removed.ts");
  git(path, "add", ".");
  git(path, "commit", "-qm", "base");
  git(path, "checkout", "-qb", "feature");
  return path;
});

describe("readThreadFiles", () => {
  it.effect("lists what is on disk and marks everything the thread changed, committed or not", () => Effect.gen(function* () {
    const path = yield* projectRepo;
    write(path, "src/committed.ts");
    git(path, "add", ".");
    git(path, "commit", "-qm", "feature");
    write(path, "src/edited.ts", "changed\n");
    write(path, "src/new file é.ts");
    rmSync(join(path, "src/removed.ts"));
    const statusBefore = git(path, "status", "--porcelain");

    const read = yield* readThreadFiles(localRepo(path), { baseBranch: "main" });

    assert.isUndefined(read.unchanged);
    if (read.unchanged) return;
    assert.deepStrictEqual([...read.files].sort(), [
      ".gitignore", "src/committed.ts", "src/edited.ts", "src/kept.ts", "src/new file é.ts",
    ]);
    assert.deepStrictEqual([...read.changes].sort((left, right) => left.path.localeCompare(right.path)), [
      { path: "src/committed.ts", status: "added" },
      { path: "src/edited.ts", status: "modified" },
      { path: "src/new file é.ts", status: "added" },
    ]);
    assert.isFalse(read.truncated);
    assert.strictEqual(git(path, "status", "--porcelain"), statusBefore);
  }).pipe(Effect.scoped));

  it.effect("shows ignored folders without listing what is inside them", () => Effect.gen(function* () {
    const path = yield* projectRepo;
    write(path, "node_modules/react/index.js");
    write(path, "src/debug.log");
    write(path, "logs/today/run.log");

    const read = yield* readThreadFiles(localRepo(path), { baseBranch: "main" });

    if (read.unchanged) return assert.fail("Expected the full listing.");
    assert.deepStrictEqual(read.unloadedDirectories, ["logs/", "node_modules/"]);
    assert.include(read.files, "src/debug.log");
    assert.deepStrictEqual([...read.ignored].sort(), ["logs/", "node_modules/", "src/debug.log"]);
    assert.deepStrictEqual(read.changes, []);
  }).pipe(Effect.scoped));

  it.effect("lists a nested repository and a submodule as folders to open", () => Effect.gen(function* () {
    const path = yield* projectRepo;
    for (const name of ["nested", "submodule"]) {
      write(path, `${name}/inner.ts`);
      git(join(path, name), "init", "-q");
      git(join(path, name), "add", ".");
      git(join(path, name), "commit", "-qm", "inner");
    }
    git(path, "-c", "advice.addEmbeddedRepo=false", "add", "submodule");

    const read = yield* readThreadFiles(localRepo(path), { baseBranch: "main" });

    if (read.unchanged) return assert.fail("Expected the full listing.");
    assert.deepStrictEqual([...read.unloadedDirectories].sort(), ["nested/", "submodule/"]);
    assert.notInclude(read.files, "submodule");
    assert.notInclude(read.files, "nested/");
  }).pipe(Effect.scoped));

  it.effect("sends nothing again while the project has not changed", () => Effect.gen(function* () {
    const path = yield* projectRepo;
    const repo = localRepo(path);
    const { hash } = yield* readThreadFiles(repo, { baseBranch: "main" });

    assert.deepStrictEqual(yield* readThreadFiles(repo, { baseBranch: "main", since: hash }), { hash, unchanged: true });

    write(path, "src/later.ts");
    const next = yield* readThreadFiles(repo, { baseBranch: "main", since: hash });
    assert.isUndefined(next.unchanged);
  }).pipe(Effect.scoped));
});

describe("readThreadDirectory", () => {
  it.effect("lists direct children and marks folders, including linked ones", () => Effect.gen(function* () {
    const path = yield* projectRepo;
    write(path, "node_modules/react/index.js");
    write(path, "node_modules/.package-lock.json");
    symlinkSync("react", join(path, "node_modules/linked"));

    const paths = yield* readThreadDirectory(localRepo(path), "node_modules/");

    assert.deepStrictEqual([...paths].sort(), ["node_modules/.package-lock.json", "node_modules/linked/", "node_modules/react/"]);
    const linked = yield* readThreadDirectory(localRepo(path), "node_modules/linked/");
    assert.deepStrictEqual(linked, ["node_modules/linked/index.js"]);
  }).pipe(Effect.scoped));
});

describe("readThreadFile", () => {
  it.effect("returns the exact text, whatever the file is called", () => Effect.gen(function* () {
    const path = yield* projectRepo;
    const content = "  first\n\nit's \"quoted\" $HOME é\n\n";
    write(path, "-odd dir/it's $HOME.ts", content);

    const file = yield* readThreadFile(localRepo(path), "-odd dir/it's $HOME.ts");

    assert.deepStrictEqual(file, { kind: "text", content, size: Buffer.byteLength(content), truncated: false });
  }).pipe(Effect.scoped));

  it.effect("does not send binary contents", () => Effect.gen(function* () {
    const path = yield* projectRepo;
    write(path, "logo.png", new Uint8Array([137, 80, 78, 71, 0, 0, 1]));
    assert.deepStrictEqual(yield* readThreadFile(localRepo(path), "logo.png"), { kind: "binary", size: 7 });
  }).pipe(Effect.scoped));

  it.effect("sends only the start of a very large file", () => Effect.gen(function* () {
    const path = yield* projectRepo;
    write(path, "large.txt", "a".repeat(1_980_000));

    const file = yield* readThreadFile(localRepo(path), "large.txt");

    assert.deepStrictEqual(file, { kind: "text", content: "a".repeat(1_000_000), size: 1_980_000, truncated: true });
  }).pipe(Effect.scoped));

  it.effect("says when the path is missing or is a folder", () => Effect.gen(function* () {
    const path = yield* projectRepo;
    for (const name of ["src/gone.ts", "src"]) {
      const error = yield* Effect.flip(readThreadFile(localRepo(path), name));
      assert.strictEqual(error._tag === "ApiError" && error.status, 404);
    }
  }).pipe(Effect.scoped));
});
