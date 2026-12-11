import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import type { DockWorktreeRequest } from "@autopr/shared/dock";
import { it } from "@effect/vitest";
import { Effect, type Scope } from "effect";
import { afterEach, describe, expect, vi } from "vite-plus/test";

import { dockLayer, tempFolder } from "./device.test-helper";
import { Git } from "./git";
import { DockPaths, fromNative } from "./paths";
import { Processes } from "./processes";

const URL = "https://github.com/Acme/Widget.git";
const FORK = "https://github.com/someone/widget.git";

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const posix = (path: string) => path.replaceAll("\\", "/");

const commit = (folder: string, file: string, content: string) => {
  writeFileSync(join(folder, file), content);
  git(folder, "add", ".");
  git(folder, "commit", "-qm", `change ${file}`);
  return git(folder, "rev-parse", "HEAD");
};

const script = (path: string, body: string) => {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return posix(path);
};

const makeRepository = (root: string, name: string) => {
  const origin = join(root, `${name}.git`);
  const clone = join(root, "code", name);
  mkdirSync(join(root, "code"), { recursive: true });
  git(root, "init", "-q", "--bare", origin);
  git(root, "clone", "-q", origin, clone);
  git(clone, "checkout", "-q", "-B", "main");
  commit(clone, "README.md", "one\n");
  git(clone, "push", "-q", "origin", "main");
  return { origin, clone };
};

const setup = Effect.gen(function* () {
  const root = yield* tempFolder;
  const config = join(root, "gitconfig");
  vi.stubEnv("GIT_CONFIG_GLOBAL", config);
  for (const [name, value] of [["user.name", "Test"], ["user.email", "test@example.com"], ["init.defaultBranch", "main"], ["protocol.file.allow", "always"]] as const) {
    git(root, "config", "--global", name, value);
  }
  const { origin, clone } = makeRepository(root, "widget");
  git(clone, "remote", "set-url", "origin", URL);
  git(clone, "config", `url.${posix(origin)}.insteadOf`, URL);
  return { root, origin, clone, code: join(root, "code") };
});

type Fixture = Effect.Success<typeof setup>;

const test = (name: string, body: (fixture: Fixture) => Effect.Effect<void, unknown, Git | Processes | DockPaths | Scope.Scope>) =>
  it.live(name, () => Effect.flatMap(setup, (fixture) => Effect.provide(body(fixture), dockLayer(join(fixture.root, "dock")))), 60_000);

const thread = (id: string) => Effect.map(DockPaths, ({ worktrees }) => {
  const folder = join(worktrees, id);
  const home = `${fromNative(worktrees)}/${id}`;
  const prepare = (folders: readonly string[], change: Partial<DockWorktreeRequest> = {}) => Git.use((service) => service.prepareWorktree({
    repository: { fullName: "Acme/Widget", cloneUrl: URL },
    path: `${home}/widget`,
    baseBranch: "main",
    featureBranch: `autopr/${id}`,
    hadWork: false,
    ...change,
  }, folders));
  return { folder, worktree: join(folder, "widget"), home, prepare, remove: Git.use((service) => service.removeWorktree(home)) };
});

const interruptCreation = (clone: string, worktree: string) => {
  const record = join(clone, ".git", "worktrees", readdirSync(join(clone, ".git", "worktrees"))[0]!);
  rmSync(join(record, "index"));
  writeFileSync(join(record, "locked"), "initializing");
  rmSync(join(worktree, "README.md"));
};

afterEach(() => vi.unstubAllEnvs());

describe("preparing a worktree", () => {
  test("starts over when the machine stopped while Git was checking out files", ({ clone, code }) => Effect.gen(function* () {
    git(clone, "push", "-q", "origin", "main:topic");
    const { worktree, prepare } = yield* thread("a");
    const pullRequest = { url: URL, branch: "topic", number: 7 };
    yield* prepare([code], { pullRequest });
    interruptCreation(clone, worktree);
    git(clone, "config", "--remove-section", "branch.autopr/a");
    expect(yield* prepare([code], { pullRequest })).toMatchObject({ upstreamBranch: "origin/topic" });
    expect(git(worktree, "status", "--porcelain")).toBe("");
    expect(existsSync(join(worktree, "README.md"))).toBe(true);
  }));

  test("adds a worktree again after its folder was deleted by hand", ({ clone, code }) => Effect.gen(function* () {
    const { folder, worktree, prepare } = yield* thread("a");
    yield* prepare([code]);
    const work = commit(worktree, "note.txt", "local\n");
    rmSync(folder, { recursive: true });
    expect(yield* prepare([code])).toMatchObject({ headSha: work });
    git(worktree, "checkout", "-q", "--detach");
    rmSync(folder, { recursive: true });
    expect(yield* prepare([code])).toMatchObject({ headSha: work });
    expect(git(clone, "branch", "--show-current")).toBe("main");
  }));

  test("serves two requests for one thread and one for another at the same time", ({ code }) => Effect.gen(function* () {
    const [one, other] = [yield* thread("a"), yield* thread("b")];
    const [first, again, second] = yield* Effect.all([one.prepare([code]), one.prepare([code]), other.prepare([code])], { concurrency: "unbounded" });
    expect(again).toEqual(first);
    expect(second.headSha).toBe(first.headSha);
    expect(git(one.worktree, "status", "--porcelain") + git(other.worktree, "status", "--porcelain")).toBe("");
  }));

  test("reopens a worktree without looking for a clone", ({ root, origin, code }) => Effect.gen(function* () {
    const { prepare } = yield* thread("a");
    const prepared = yield* prepare([code]);
    expect(yield* prepare([], { repository: { fullName: "Acme/Widget", cloneUrl: origin } })).toEqual(prepared);
    expect(existsSync(join(root, "dock", "repos"))).toBe(false);
  }));

  test("finds the linked clone again without asking Git about every other clone", ({ root, code }) => Effect.gen(function* () {
    for (const name of ["one", "two", "three"]) git(code, "init", "-q", name);
    yield* (yield* thread("a")).prepare([code]);
    const trace = join(root, "trace");
    vi.stubEnv("GIT_TRACE", trace);
    yield* (yield* thread("b")).prepare([code]);
    expect(readFileSync(trace, "utf8").match(/built-in: git remote get-url/g)).toHaveLength(1);
  }));

  test("keeps the worktree and its note when the user's post-checkout hook fails", ({ clone, code }) => Effect.gen(function* () {
    script(join(clone, ".git", "hooks", "post-checkout"), "exit 2");
    const { worktree, prepare } = yield* thread("a");
    expect((yield* prepare([code], { hadWork: true })).note).toContain("never pushed");
    expect(git(worktree, "status", "--porcelain")).toBe("");
  }));

  test("does not fetch the clone's submodules or move its own branches", ({ root, clone, code }) => Effect.gen(function* () {
    const library = makeRepository(root, "library");
    git(clone, "submodule", "-q", "add", library.origin, "lib");
    git(clone, "commit", "-qm", "library");
    git(clone, "push", "-q", "origin", "main");
    const other = join(root, "other");
    git(root, "clone", "-q", "--recurse-submodules", join(root, "widget.git"), other);
    commit(library.clone, "new.txt", "new\n");
    git(library.clone, "push", "-q", "origin", "main");
    git(join(other, "lib"), "pull", "-q", "origin", "main");
    git(other, "commit", "-qam", "newer library");
    git(other, "push", "-q", "origin", "main");

    git(clone, "checkout", "-q", "-b", "mine");
    git(clone, "branch", "-f", "main", commit(clone, "mine.txt", "mine\n"));
    git(clone, "config", "remote.origin.fetch", "+refs/*:refs/*");
    git(join(clone, "lib"), "remote", "set-url", "origin", join(root, "unreachable.git"));
    const before = git(clone, "for-each-ref", "refs/heads", "refs/tags");
    const { prepare } = yield* thread("a");
    const { headSha } = yield* prepare([code]);
    expect(headSha).toBe(git(other, "rev-parse", "HEAD"));
    expect(git(clone, "for-each-ref", "--exclude=refs/heads/autopr/a", "refs/heads", "refs/tags")).toBe(before);
  }));

  test("uses the ssh command the user configured, without prompts", ({ root, origin, clone, code }) => Effect.gen(function* () {
    vi.stubEnv("GIT_SSH_COMMAND", undefined);
    vi.stubEnv("GIT_SSH", undefined);
    mkdirSync(join(root, "my tools"));
    const ssh = script(join(root, "my tools", "ssh"), `echo "$*" >> '${posix(join(root, "ssh.log"))}'\nexec git upload-pack '${posix(origin)}'`);
    git(clone, "remote", "set-url", "origin", "git@github.com:Acme/Widget.git");
    git(clone, "config", "core.sshCommand", `"${ssh}" -i work-key`);
    yield* (yield* thread("a")).prepare([code]);
    expect(readFileSync(join(root, "ssh.log"), "utf8")).toContain("-i work-key -o BatchMode=yes");
  }));

  test("fails instead of opening the desktop's password prompt", ({ root, origin, clone, code }) => Effect.gen(function* () {
    const server = yield* Effect.acquireRelease(
      Effect.callback<ReturnType<typeof createServer>>((resume) => {
        const listening = createServer((_, response) => response.writeHead(401, { "WWW-Authenticate": "Basic realm=\"git\"" }).end());
        listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
      }),
      (listening) => Effect.sync(() => listening.close()),
    );
    vi.stubEnv("GIT_ASKPASS", undefined);
    vi.stubEnv("SSH_ASKPASS", script(join(root, "askpass"), `echo asked >> '${posix(join(root, "asked"))}'`));
    git(clone, "config", "--unset", `url.${posix(origin)}.insteadOf`);
    git(clone, "config", `url.http://127.0.0.1:${(server.address() as AddressInfo).port}/.insteadOf`, "https://github.com/");
    const failed = yield* Effect.flip((yield* thread("a")).prepare([code]));
    expect(failed.message).toContain("Could not fetch main");
    expect(existsSync(join(root, "asked"))).toBe(false);
  }));

  test("reads a fork's pull request from origin when the fork cannot be reached", ({ root, clone, code }) => Effect.gen(function* () {
    git(clone, "checkout", "-q", "-b", "elsewhere");
    const head = commit(clone, "fork.txt", "fork\n");
    git(clone, "push", "-q", "origin", "elsewhere:refs/pull/7/head");
    git(clone, "config", `url.${posix(join(root, "unreachable.git"))}.insteadOf`, FORK);
    const prepared = yield* (yield* thread("a")).prepare([code], { pullRequest: { url: FORK, branch: "topic", number: 7 } });
    expect(prepared.headSha).toBe(head);
  }));

  test("refuses a branch that the user is rebasing", ({ clone, code }) => Effect.gen(function* () {
    git(clone, "checkout", "-q", "-b", "autopr/a");
    commit(clone, "README.md", "theirs\n");
    git(clone, "checkout", "-q", "main");
    commit(clone, "README.md", "ours\n");
    git(clone, "checkout", "-q", "autopr/a");
    expect(() => git(clone, "rebase", "main")).toThrow();
    const { worktree, prepare } = yield* thread("a");
    yield* Effect.flip(prepare([code]));
    expect(existsSync(worktree)).toBe(false);
  }));

  test("calls the remote of its own clone origin, whatever the user's default is", ({ root, origin }) => Effect.gen(function* () {
    git(root, "config", "--global", "clone.defaultRemoteName", "upstream");
    git(root, "config", "--global", `url.${posix(origin)}.insteadOf`, URL);
    const { worktree, prepare } = yield* thread("a");
    yield* prepare([]);
    expect(existsSync(join(worktree, "README.md"))).toBe(true);
  }));
});

describe("removing a thread's worktrees", () => {
  test("keeps new files and submodule changes that the user's settings hide from git status", ({ root, clone, code }) => Effect.gen(function* () {
    const library = makeRepository(root, "library");
    git(clone, "submodule", "-q", "add", library.origin, "lib");
    git(clone, "config", "-f", ".gitmodules", "submodule.lib.ignore", "all");
    git(clone, "add", ".");
    git(clone, "commit", "-qm", "library");
    git(clone, "push", "-q", "origin", "main");
    git(clone, "config", "status.showUntrackedFiles", "no");
    const { worktree, prepare, remove } = yield* thread("a");
    yield* prepare([code]);
    git(worktree, "submodule", "-q", "update", "--init");

    writeFileSync(join(worktree, "new.txt"), "new\n");
    expect(yield* remove).toEqual({ removed: false });
    rmSync(join(worktree, "new.txt"));

    writeFileSync(join(worktree, "lib", "README.md"), "edited\n");
    expect(yield* remove).toEqual({ removed: false });
    git(join(worktree, "lib"), "checkout", "-q", "README.md");

    const fixed = commit(join(worktree, "lib"), "fix.txt", "fix\n");
    git(worktree, "update-index", "--cacheinfo", `160000,${fixed},lib`);
    git(worktree, "commit", "-qm", "newer library");
    git(worktree, "push", "-q", "origin", "autopr/a");
    expect(yield* remove).toEqual({ removed: false });
    git(join(worktree, "lib"), "push", "-q", "origin", "HEAD:main");
    expect(yield* remove).toEqual({ removed: true });
    expect(existsSync(worktree)).toBe(false);
  }));

  test("also removes other clones the agent made there, unless they hold unsaved work", ({ origin, code }) => Effect.gen(function* () {
    const { folder, prepare, remove } = yield* thread("a");
    yield* prepare([code]);
    git(folder, "init", "-q", "scratch");
    git(folder, "clone", "-q", origin, "reference");
    const reference = join(folder, "reference");
    git(reference, "checkout", "-q", "-b", "idea");
    commit(reference, "idea.txt", "idea\n");
    git(reference, "checkout", "-q", "main");
    expect(yield* remove).toEqual({ removed: false });
    git(reference, "push", "-q", "origin", "idea");
    expect(yield* remove).toEqual({ removed: true });
    expect(existsSync(folder)).toBe(false);
  }));

  test("removes a worktree that was never finished", ({ clone, code }) => Effect.gen(function* () {
    const { folder, worktree, prepare, remove } = yield* thread("a");
    yield* prepare([code]);
    interruptCreation(clone, worktree);
    expect(yield* remove).toEqual({ removed: true });
    expect(existsSync(folder)).toBe(false);
    expect(git(clone, "worktree", "list", "--porcelain")).not.toContain("initializing");
  }));

  test("takes the thread's turn snapshots out of the user's clone, and no other thread's", ({ clone, code }) => Effect.gen(function* () {
    const { prepare, remove } = yield* thread("a");
    yield* prepare([code]);
    for (const ref of ["refs/autopr/turns/a/1", "refs/autopr/turns/a/2", "refs/autopr/turns/ab/1", "refs/autopr/turns/b/1"]) git(clone, "update-ref", ref, "HEAD");
    expect(yield* remove).toEqual({ removed: true });
    expect(git(clone, "for-each-ref", "--format=%(refname)", "refs/autopr/").split("\n")).toEqual(["refs/autopr/turns/ab/1", "refs/autopr/turns/b/1"]);
  }));

  test("stops the thread's processes even when it keeps the worktree", ({ code }) => Effect.gen(function* () {
    const { worktree, home, prepare, remove } = yield* thread("a");
    yield* prepare([code]);
    yield* Processes.use((processes) => processes.start({ command: "echo started > new.txt; sleep 2; echo alive > late.txt", cwd: `${home}/widget`, env: {} }));
    yield* Effect.sleep("500 millis");
    expect(yield* remove).toEqual({ removed: false });
    yield* Effect.sleep("2500 millis");
    expect(existsSync(join(worktree, "late.txt"))).toBe(false);
  }));

  test("touches nothing outside the dock's own worktrees folder", ({ root, code }) => Effect.gen(function* () {
    yield* (yield* thread("a")).prepare([code]);
    const { worktrees } = yield* DockPaths;
    mkdirSync(`${worktrees}-backup/a`, { recursive: true });
    const base = fromNative(worktrees);
    for (const home of [base, `${base}/..`, `${base}/.`, `${base}/a/..`, `${base}/a/../../..`, `${base}-backup/a`, `${base}/a/widget`, fromNative(root)]) {
      expect(yield* Effect.flip(Git.use((service) => service.removeWorktree(home)))).toMatchObject({ code: "not_a_worktree" });
    }
    expect(readdirSync(root)).toContain("dock");
  }));
});
