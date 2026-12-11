import * as NodeSocketServer from "@effect/platform-node-shared/NodeSocketServer";
import type { DockWorktreeRequest } from "@autopr/shared/dock-protocol";
import { it } from "@effect/vitest";
import { Effect, FileSystem, type Layer, Path, type Scope } from "effect";
import { NetAddress } from "effect/net";
import { afterEach, describe, expect, vi } from "vite-plus/test";

import { dockLayer, exists, git, tempFolder } from "./device.test-helper";
import { Git } from "./git";
import { DockPaths } from "./paths";
import { Processes } from "./processes";

const URL = "https://github.com/Acme/Widget.git";
const FORK = "https://github.com/someone/widget.git";
const UNAUTHORIZED = "HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"git\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";

const posix = (path: string) => path.replaceAll("\\", "/");

const commit = Effect.fnUntraced(function* (folder: string, file: string, content: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.writeFileString(path.join(folder, file), content);
  yield* git(folder, "add", ".");
  yield* git(folder, "commit", "-qm", `change ${file}`);
  return yield* git(folder, "rev-parse", "HEAD");
});

const script = Effect.fnUntraced(function* (file: string, body: string) {
  const fs = yield* FileSystem.FileSystem;
  yield* fs.writeFileString(file, `#!/bin/sh\n${body}\n`);
  yield* fs.chmod(file, 0o755);
  return posix(file);
});

const makeRepository = Effect.fnUntraced(function* (root: string, name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const origin = path.join(root, `${name}.git`);
  const clone = path.join(root, "code", name);
  yield* fs.makeDirectory(path.join(root, "code"), { recursive: true });
  yield* git(root, "init", "-q", "--bare", origin);
  yield* git(root, "clone", "-q", origin, clone);
  yield* git(clone, "checkout", "-q", "-B", "main");
  yield* commit(clone, "README.md", "one\n");
  yield* git(clone, "push", "-q", "origin", "main");
  return { origin, clone };
});

const setup = Effect.fnUntraced(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(root, "gitconfig"));
  for (const [name, value] of [["user.name", "Test"], ["user.email", "test@example.com"], ["init.defaultBranch", "main"], ["protocol.file.allow", "always"]] as const) {
    yield* git(root, "config", "--global", name, value);
  }
  const { origin, clone } = yield* makeRepository(root, "widget");
  yield* git(clone, "remote", "set-url", "origin", URL);
  yield* git(clone, "config", `url.${posix(origin)}.insteadOf`, URL);
  return { fs, path, root, origin, clone, code: path.join(root, "code") };
});

type Fixture = Effect.Success<ReturnType<typeof setup>>;

const test = (name: string, body: (fixture: Fixture) => Effect.Effect<void, unknown, Layer.Success<ReturnType<typeof dockLayer>> | Scope.Scope>) =>
  it.live(name, () => Effect.gen(function* () {
    const root = yield* tempFolder;
    yield* Effect.provide(Effect.flatMap(setup(root), body), dockLayer(root, "dock"));
  }), 60_000);

const thread = Effect.fnUntraced(function* (id: string) {
  const path = yield* Path.Path;
  const service = yield* Git;
  const { fromNative, worktrees } = yield* DockPaths;
  const folder = path.join(worktrees, id);
  const home = `${fromNative(worktrees)}/${id}`;
  const prepare = (folders: readonly string[], change: Partial<DockWorktreeRequest> = {}) => service.prepareWorktree({
    repository: { fullName: "Acme/Widget", cloneUrl: URL },
    path: `${home}/widget`,
    baseBranch: "main",
    featureBranch: `autopr/${id}`,
    hadWork: false,
    ...change,
  }, folders);
  return { folder, worktree: path.join(folder, "widget"), home, prepare, remove: service.removeWorktree(home) };
});

const interruptCreation = Effect.fnUntraced(function* (clone: string, worktree: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const records = path.join(clone, ".git", "worktrees");
  const record = path.join(records, (yield* fs.readDirectory(records))[0]!);
  yield* fs.remove(path.join(record, "index"));
  yield* fs.writeFileString(path.join(record, "locked"), "initializing");
  yield* fs.remove(path.join(worktree, "README.md"));
});

const refusingServer = Effect.gen(function* () {
  const server = yield* NodeSocketServer.make({ host: "127.0.0.1", port: 0 });
  yield* Effect.forkScoped(server.run(Effect.fnUntraced(function* (socket) {
    const { pull } = yield* socket.reader;
    const writer = yield* socket.writer;
    yield* pull;
    yield* writer.write(UNAUTHORIZED);
  }, Effect.scoped)));
  return NetAddress.isInetAddressV4(server.address) ? server.address.port : 0;
});

afterEach(() => vi.unstubAllEnvs());

describe("preparing a worktree", () => {
  test("starts over when the machine stopped while Git was checking out files", ({ path, clone, code }) => Effect.gen(function* () {
    yield* git(clone, "push", "-q", "origin", "main:topic");
    const { worktree, prepare } = yield* thread("a");
    const pullRequest = { url: URL, branch: "topic", number: 7 };
    yield* prepare([code], { pullRequest });
    yield* interruptCreation(clone, worktree);
    yield* git(clone, "config", "--remove-section", "branch.autopr/a");
    expect(yield* prepare([code], { pullRequest })).toMatchObject({ upstreamBranch: "origin/topic" });
    expect(yield* git(worktree, "status", "--porcelain")).toBe("");
    expect(yield* exists(path.join(worktree, "README.md"))).toBe(true);
  }));

  test("adds a worktree again after its folder was deleted by hand", ({ fs, clone, code }) => Effect.gen(function* () {
    const { folder, worktree, prepare } = yield* thread("a");
    yield* prepare([code]);
    const work = yield* commit(worktree, "note.txt", "local\n");
    yield* fs.remove(folder, { recursive: true });
    expect(yield* prepare([code])).toMatchObject({ headSha: work });
    yield* git(worktree, "checkout", "-q", "--detach");
    yield* fs.remove(folder, { recursive: true });
    expect(yield* prepare([code])).toMatchObject({ headSha: work });
    expect(yield* git(clone, "branch", "--show-current")).toBe("main");
  }));

  test("serves two requests for one thread and one for another at the same time", ({ code }) => Effect.gen(function* () {
    const [one, other] = [yield* thread("a"), yield* thread("b")];
    const [first, again, second] = yield* Effect.all([one.prepare([code]), one.prepare([code]), other.prepare([code])], { concurrency: "unbounded" });
    expect(again).toEqual(first);
    expect(second.headSha).toBe(first.headSha);
    for (const { worktree } of [one, other]) expect(yield* git(worktree, "status", "--porcelain")).toBe("");
  }));

  test("reopens a worktree without looking for a clone", ({ path, root, origin, code }) => Effect.gen(function* () {
    const { prepare } = yield* thread("a");
    const prepared = yield* prepare([code]);
    expect(yield* prepare([], { repository: { fullName: "Acme/Widget", cloneUrl: origin } })).toEqual(prepared);
    expect(yield* exists(path.join(root, "dock", "repos"))).toBe(false);
  }));

  test("finds the linked clone again without asking Git about every other clone", ({ fs, path, root, code }) => Effect.gen(function* () {
    for (const name of ["one", "two", "three"]) yield* git(code, "init", "-q", name);
    yield* (yield* thread("a")).prepare([code]);
    const trace = path.join(root, "trace");
    vi.stubEnv("GIT_TRACE", trace);
    yield* (yield* thread("b")).prepare([code]);
    expect((yield* fs.readFileString(trace)).match(/built-in: git remote get-url/g)).toHaveLength(1);
  }));

  test("keeps the worktree and its note when the user's post-checkout hook fails", ({ path, clone, code }) => Effect.gen(function* () {
    yield* script(path.join(clone, ".git", "hooks", "post-checkout"), "exit 2");
    const { worktree, prepare } = yield* thread("a");
    expect((yield* prepare([code], { hadWork: true })).note).toContain("never pushed");
    expect(yield* git(worktree, "status", "--porcelain")).toBe("");
  }));

  test("does not fetch the clone's submodules or move its own branches", ({ path, root, clone, code }) => Effect.gen(function* () {
    const library = yield* makeRepository(root, "library");
    yield* git(clone, "submodule", "-q", "add", library.origin, "lib");
    yield* git(clone, "commit", "-qm", "library");
    yield* git(clone, "push", "-q", "origin", "main");
    const other = path.join(root, "other");
    yield* git(root, "clone", "-q", "--recurse-submodules", path.join(root, "widget.git"), other);
    yield* commit(library.clone, "new.txt", "new\n");
    yield* git(library.clone, "push", "-q", "origin", "main");
    yield* git(path.join(other, "lib"), "pull", "-q", "origin", "main");
    yield* git(other, "commit", "-qam", "newer library");
    yield* git(other, "push", "-q", "origin", "main");

    yield* git(clone, "checkout", "-q", "-b", "mine");
    yield* git(clone, "branch", "-f", "main", yield* commit(clone, "mine.txt", "mine\n"));
    yield* git(clone, "config", "remote.origin.fetch", "+refs/*:refs/*");
    yield* git(path.join(clone, "lib"), "remote", "set-url", "origin", path.join(root, "unreachable.git"));
    const before = yield* git(clone, "for-each-ref", "refs/heads", "refs/tags");
    const { prepare } = yield* thread("a");
    const { headSha } = yield* prepare([code]);
    expect(headSha).toBe(yield* git(other, "rev-parse", "HEAD"));
    expect(yield* git(clone, "for-each-ref", "--exclude=refs/heads/autopr/a", "refs/heads", "refs/tags")).toBe(before);
  }));

  test("uses the ssh command the user configured, without prompts", ({ fs, path, root, origin, clone, code }) => Effect.gen(function* () {
    vi.stubEnv("GIT_SSH_COMMAND", undefined);
    vi.stubEnv("GIT_SSH", undefined);
    yield* fs.makeDirectory(path.join(root, "my tools"));
    const ssh = yield* script(path.join(root, "my tools", "ssh"), `echo "$*" >> '${posix(path.join(root, "ssh.log"))}'\nexec git upload-pack '${posix(origin)}'`);
    yield* git(clone, "remote", "set-url", "origin", "git@github.com:Acme/Widget.git");
    yield* git(clone, "config", "core.sshCommand", `"${ssh}" -i work-key`);
    yield* (yield* thread("a")).prepare([code]);
    expect(yield* fs.readFileString(path.join(root, "ssh.log"))).toContain("-i work-key -o BatchMode=yes");
  }));

  test("fails instead of opening the desktop's password prompt", ({ path, root, origin, clone, code }) => Effect.gen(function* () {
    const port = yield* refusingServer;
    vi.stubEnv("GIT_ASKPASS", undefined);
    vi.stubEnv("SSH_ASKPASS", yield* script(path.join(root, "askpass"), `echo asked >> '${posix(path.join(root, "asked"))}'`));
    yield* git(clone, "config", "--unset", `url.${posix(origin)}.insteadOf`);
    yield* git(clone, "config", `url.http://127.0.0.1:${port}/.insteadOf`, "https://github.com/");
    const failed = yield* Effect.flip((yield* thread("a")).prepare([code]));
    expect(failed.message).toContain("Could not fetch main");
    expect(yield* exists(path.join(root, "asked"))).toBe(false);
  }));

  test("reads a fork's pull request from origin when the fork cannot be reached", ({ path, root, clone, code }) => Effect.gen(function* () {
    yield* git(clone, "checkout", "-q", "-b", "elsewhere");
    const head = yield* commit(clone, "fork.txt", "fork\n");
    yield* git(clone, "push", "-q", "origin", "elsewhere:refs/pull/7/head");
    yield* git(clone, "config", `url.${posix(path.join(root, "unreachable.git"))}.insteadOf`, FORK);
    const prepared = yield* (yield* thread("a")).prepare([code], { pullRequest: { url: FORK, branch: "topic", number: 7 } });
    expect(prepared.headSha).toBe(head);
  }));

  test("refuses a branch that the user is rebasing", ({ clone, code }) => Effect.gen(function* () {
    yield* git(clone, "checkout", "-q", "-b", "autopr/a");
    yield* commit(clone, "README.md", "theirs\n");
    yield* git(clone, "checkout", "-q", "main");
    yield* commit(clone, "README.md", "ours\n");
    yield* git(clone, "checkout", "-q", "autopr/a");
    yield* Effect.flip(git(clone, "rebase", "main"));
    const { worktree, prepare } = yield* thread("a");
    yield* Effect.flip(prepare([code]));
    expect(yield* exists(worktree)).toBe(false);
  }));

  test("calls the remote of its own clone origin, whatever the user's default is", ({ path, root, origin }) => Effect.gen(function* () {
    yield* git(root, "config", "--global", "clone.defaultRemoteName", "upstream");
    yield* git(root, "config", "--global", `url.${posix(origin)}.insteadOf`, URL);
    const { worktree, prepare } = yield* thread("a");
    yield* prepare([]);
    expect(yield* exists(path.join(worktree, "README.md"))).toBe(true);
  }));
});

describe("removing a thread's worktrees", () => {
  test("keeps new files and submodule changes that the user's settings hide from git status", ({ fs, path, root, clone, code }) => Effect.gen(function* () {
    const library = yield* makeRepository(root, "library");
    yield* git(clone, "submodule", "-q", "add", library.origin, "lib");
    yield* git(clone, "config", "-f", ".gitmodules", "submodule.lib.ignore", "all");
    yield* git(clone, "add", ".");
    yield* git(clone, "commit", "-qm", "library");
    yield* git(clone, "push", "-q", "origin", "main");
    yield* git(clone, "config", "status.showUntrackedFiles", "no");
    const { worktree, prepare, remove } = yield* thread("a");
    yield* prepare([code]);
    yield* git(worktree, "submodule", "-q", "update", "--init");

    yield* fs.writeFileString(path.join(worktree, "new.txt"), "new\n");
    expect(yield* remove).toEqual({ removed: false });
    yield* fs.remove(path.join(worktree, "new.txt"));

    yield* fs.writeFileString(path.join(worktree, "lib", "README.md"), "edited\n");
    expect(yield* remove).toEqual({ removed: false });
    yield* git(path.join(worktree, "lib"), "checkout", "-q", "README.md");

    const fixed = yield* commit(path.join(worktree, "lib"), "fix.txt", "fix\n");
    yield* git(worktree, "update-index", "--cacheinfo", `160000,${fixed},lib`);
    yield* git(worktree, "commit", "-qm", "newer library");
    yield* git(worktree, "push", "-q", "origin", "autopr/a");
    expect(yield* remove).toEqual({ removed: false });
    yield* git(path.join(worktree, "lib"), "push", "-q", "origin", "HEAD:main");
    expect(yield* remove).toEqual({ removed: true });
    expect(yield* exists(worktree)).toBe(false);
  }));

  test("also removes other clones the agent made there, unless they hold unsaved work", ({ path, origin, code }) => Effect.gen(function* () {
    const { folder, prepare, remove } = yield* thread("a");
    yield* prepare([code]);
    yield* git(folder, "init", "-q", "scratch");
    yield* git(folder, "clone", "-q", origin, "reference");
    const reference = path.join(folder, "reference");
    yield* git(reference, "checkout", "-q", "-b", "idea");
    yield* commit(reference, "idea.txt", "idea\n");
    yield* git(reference, "checkout", "-q", "main");
    expect(yield* remove).toEqual({ removed: false });
    yield* git(reference, "push", "-q", "origin", "idea");
    expect(yield* remove).toEqual({ removed: true });
    expect(yield* exists(folder)).toBe(false);
  }));

  test("removes a worktree that was never finished", ({ clone, code }) => Effect.gen(function* () {
    const { folder, worktree, prepare, remove } = yield* thread("a");
    yield* prepare([code]);
    yield* interruptCreation(clone, worktree);
    expect(yield* remove).toEqual({ removed: true });
    expect(yield* exists(folder)).toBe(false);
    expect(yield* git(clone, "worktree", "list", "--porcelain")).not.toContain("initializing");
  }));

  test("takes the thread's turn snapshots out of the user's clone, and no other thread's", ({ clone, code }) => Effect.gen(function* () {
    const { prepare, remove } = yield* thread("a");
    yield* prepare([code]);
    for (const ref of ["refs/autopr/turns/a/1", "refs/autopr/turns/a/2", "refs/autopr/turns/ab/1", "refs/autopr/turns/b/1"]) yield* git(clone, "update-ref", ref, "HEAD");
    expect(yield* remove).toEqual({ removed: true });
    expect((yield* git(clone, "for-each-ref", "--format=%(refname)", "refs/autopr/")).split("\n")).toEqual(["refs/autopr/turns/ab/1", "refs/autopr/turns/b/1"]);
  }));

  test("stops the thread's processes even when it keeps the worktree", ({ path, code }) => Effect.gen(function* () {
    const { worktree, home, prepare, remove } = yield* thread("a");
    yield* prepare([code]);
    yield* Processes.use((processes) => processes.start({ command: "echo started > new.txt; sleep 2; echo alive > late.txt", cwd: `${home}/widget`, env: {} }));
    yield* Effect.sleep("500 millis");
    expect(yield* remove).toEqual({ removed: false });
    yield* Effect.sleep("2500 millis");
    expect(yield* exists(path.join(worktree, "late.txt"))).toBe(false);
  }));

  test("touches nothing outside the dock's own worktrees folder", ({ fs, root, code }) => Effect.gen(function* () {
    yield* (yield* thread("a")).prepare([code]);
    const { fromNative, worktrees } = yield* DockPaths;
    yield* fs.makeDirectory(`${worktrees}-backup/a`, { recursive: true });
    const base = fromNative(worktrees);
    for (const home of [base, `${base}/..`, `${base}/.`, `${base}/a/..`, `${base}/a/../../..`, `${base}-backup/a`, `${base}/a/widget`, fromNative(root)]) {
      expect(yield* Effect.flip(Git.use((service) => service.removeWorktree(home)))).toMatchObject({ code: "not_a_worktree" });
    }
    expect(yield* fs.readDirectory(root)).toContain("dock");
  }));
});
