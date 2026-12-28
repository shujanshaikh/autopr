import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));

import {
  SandboxError,
  Sandboxes,
  SandboxProviderFailure,
  SandboxRefused,
  type SandboxHandle,
  type SdkSandboxHandle,
} from "@autopr/agent/sandbox";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Redacted } from "effect";

import { commitChanges, openSandboxRepo, prepareCommit, pullBranch, pushBranchIfNeeded, renameBranch, type SandboxRepo } from "./sandbox-git-server";
import { readThreadGitStatus } from "./thread-git-status-server";

const worktree = "/home/.autopr/worktrees/autopr/thread-1";

type Reply = { exitCode?: number; stdout?: string; stderr?: string };

const refused = (operation: string) =>
  Effect.fail(new SandboxError({ reason: new SandboxRefused({ message: `${operation} is not faked.` }) }));

function fakeSandbox(reply: (command: string, options: { cwd: string; stdin?: string }) => Reply = () => ({})) {
  const commands: Array<{ command: string; cwd: string }> = [];
  const uploaded = new Map<string, string>();
  const removed: Array<{ path: string; recursive?: boolean }> = [];
  let failRemove = false;
  const answer = (command: string, options: { cwd: string; stdin?: string }) => {
    const bare = command.replace(/^(export [A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|\\')+; )+/, "");
    commands.push({ command: bare, cwd: options.cwd });
    const { exitCode = 0, stdout = "", stderr = "" } = reply(bare, options);
    return { exitCode, stdout, stderr };
  };
  const sdk = {
    run: async (command: string, options: { cwd: string; stdin?: string }) => answer(command, options),
    files: {
      write: async (path: string, data: string) => {
        uploaded.set(path, data);
      },
      remove: async (path: string, options?: { recursive?: boolean }) => {
        if (failRemove) throw new Error("cleanup denied");
        removed.push({ path, recursive: options?.recursive });
      },
    },
  } as unknown as SdkSandboxHandle;
  const handle = (): SandboxHandle => ({
    id: "sandbox-1",
    name: undefined,
    labels: {},
    keepAlive: Effect.void,
    attach: Effect.succeed(sdk),
  });

  const layer = () => Layer.succeed(Sandboxes, Sandboxes.of({
    fork: () => refused("fork"),
    snapshot: () => refused("snapshot"),
    deleteSnapshot: () => refused("deleteSnapshot"),
    create: () => refused("create"),
    start: () => refused("start"),
    status: () => refused("status"),
    inspect: () => Effect.succeed(handle()),
    delete: () => refused("delete"),
    connect: () => Effect.succeed({ sandbox: handle(), sdk }),
    session: () => refused("session"),
    streamUrl: () => refused("streamUrl"),
    hostPort: () => refused("hostPort"),
    readFile: () => refused("readFile"),
  }));
  return {
    commands,
    uploaded,
    removed,
    layer,
    failRemoves: () => {
      failRemove = true;
    },
  };
}

const openWorktree = openSandboxRepo({ sandboxId: "sandbox-1", path: worktree });

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8" });

const localRepo = Effect.acquireRelease(
  Effect.sync(() => {
    const path = mkdtempSync(join(tmpdir(), "prepare commit's "));
    git(path, "init", "-q", "-b", "autopr/fix");
    return path;
  }),
  (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
);

const committedRepo = Effect.tap(localRepo, (path) => Effect.sync(() => {
  writeFileSync(join(path, "app.ts"), "one\n");
  git(path, "add", ".");
  git(path, "commit", "-qm", "feat: first");
}));

const staged = (path: string) => git(path, "diff", "--cached", "--name-only", "-z").split("\0").filter(Boolean);

function prepare(path: string, env: Record<string, string> = {}) {
  const sandbox = fakeSandbox((command) => {
    const result = spawnSync("sh", ["-c", command], { cwd: "/tmp", encoding: "utf8", env: { ...process.env, ...env } });
    return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
  });
  return openSandboxRepo({ sandboxId: "sandbox-1", path }).pipe(
    Effect.flatMap((repo) => prepareCommit(repo, "autopr/fix")),
    Effect.tap(() => Effect.sync(() => assert.strictEqual(sandbox.commands.length, 1))),
    Effect.provide(sandbox.layer()),
  );
}

const commitMachine = Effect.map(committedRepo, (path) => {
  const at = (name: string) => join(path, ".git", name);
  mkdirSync(at("bin"));
  const script = (name: string, body: string) => writeFileSync(at(name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const write = (name: string, contents: string) => writeFileSync(join(path, name), contents);
  const read = (...args: string[]) => git(path, ...args).trim();
  const commit = (options: { env?: Record<string, string>; loseReply?: boolean } = {}) => {
    const sandbox = fakeSandbox((command, { cwd }) => {
      const result = spawnSync("sh", ["-c", command], {
        cwd,
        encoding: "utf8",
        env: { ...process.env, PATH: `${at("bin")}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", ...options.env },
      });
      if (options.loseReply) throw new Error("connection lost");
      return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
    });
    const sentOne = () => Effect.sync(() => assert.strictEqual(sandbox.commands.length, 1));
    return openSandboxRepo({ sandboxId: "sandbox-1", path }).pipe(
      Effect.flatMap((repo) => commitChanges(repo, {
        commitMessage: "fix: it's $(id) \"quoted\" `x`\n\nbody",
        authorName: "Ada O'Neil",
        authorEmail: "ada@example.com",
      })),
      Effect.tap(sentOne),
      Effect.tapError(sentOne),
      Effect.provide(sandbox.layer()),
    );
  };
  return { path, at, script, write, read, commit, commits: () => Number(read("rev-list", "--count", "HEAD")) };
});

describe("commitChanges", () => {
  it.effect("commits every change but the artifacts with one command, whatever the files are called", () => Effect.gen(function* () {
    const machine = yield* commitMachine;
    const names = ["-dash.txt", "line\nbreak.txt", "quote's \"two\".txt", "späce ü.txt"];
    machine.write("app.ts", "two\n");
    for (const name of names) machine.write(name, "new\n");
    mkdirSync(join(machine.path, ".autopr/artifacts"), { recursive: true });
    machine.write(".autopr/artifacts/shot.txt", "shot\n");
    git(machine.path, "add", "-f", ".autopr/artifacts/shot.txt");

    const result = yield* machine.commit();

    assert.isTrue(result.committed);
    assert.strictEqual(result.commitSha, machine.read("rev-parse", "HEAD"));
    assert.include(result.diagnostics, "5 files changed");
    assert.sameMembers(git(machine.path, "show", "--format=", "--name-only", "-z").split("\0").filter(Boolean), ["app.ts", ...names]);
    assert.strictEqual(
      machine.read("log", "-1", "--format=%an <%ae> %cn <%ce>%n%B"),
      "Ada O'Neil <ada@example.com> Ada O'Neil <ada@example.com>\nfix: it's $(id) \"quoted\" `x`\n\nbody",
    );
    assert.strictEqual(machine.read("status", "--porcelain"), "?? .autopr/");
  }).pipe(Effect.scoped));

  it.effect("commits a file whose whole name is a space", () => Effect.gen(function* () {
    const machine = yield* commitMachine;
    machine.write(" ", "new\n");
    assert.isTrue((yield* machine.commit()).committed);
    assert.strictEqual(git(machine.path, "show", "--format=", "--name-only", "-z"), " \0");
  }).pipe(Effect.scoped));

  it.effect("fails when the artifacts are the only change", () => Effect.gen(function* () {
    const machine = yield* commitMachine;
    mkdirSync(join(machine.path, ".autopr/artifacts"), { recursive: true });
    machine.write(".autopr/artifacts/shot.txt", "shot\n");
    const failure = yield* Effect.flip(machine.commit());
    assert.strictEqual(failure._tag, "SandboxNoChangesError");
    assert.strictEqual(machine.commits(), 1);
  }).pipe(Effect.scoped));

  it.effect("reuses the current commit of a clean repository, even when Git prints warnings", () => Effect.gen(function* () {
    const machine = yield* commitMachine;
    const reused = { committed: false, commitSha: machine.read("rev-parse", "HEAD"), diagnostics: undefined };
    assert.deepStrictEqual(yield* machine.commit(), reused);
    assert.deepStrictEqual(yield* machine.commit({ env: { GIT_TRACE: "1" } }), reused);
    git(machine.path, "checkout", "-q", "--detach");
    assert.deepStrictEqual(yield* machine.commit(), reused);
  }).pipe(Effect.scoped));

  it.effect("refuses a detached HEAD with changes and stages nothing", () => Effect.gen(function* () {
    const machine = yield* commitMachine;
    machine.write("app.ts", "two\n");
    git(machine.path, "checkout", "-q", "--detach");
    const failure = yield* Effect.flip(machine.commit());
    assert.strictEqual(failure._tag, "SandboxGitError");
    assert.strictEqual(failure.message, "The sandbox repository is not on a named branch.");
    assert.deepStrictEqual(staged(machine.path), []);
  }).pipe(Effect.scoped));

  it.effect("commits on whichever branch is checked out", () => Effect.gen(function* () {
    const machine = yield* commitMachine;
    machine.write("app.ts", "two\n");
    git(machine.path, "checkout", "-qb", "other");
    const { commitSha } = yield* machine.commit();
    assert.strictEqual(machine.read("rev-parse", "refs/heads/other"), commitSha);
    assert.notStrictEqual(machine.read("rev-parse", "refs/heads/autopr/fix"), commitSha);
  }).pipe(Effect.scoped));

  it.effect("reports a hook that refuses, with a secret it prints redacted", () => Effect.gen(function* () {
    const machine = yield* commitMachine;
    machine.write("app.ts", "two\n");
    machine.script("hooks/pre-commit", "echo API_TOKEN=abcdef123; echo 'lint failed' >&2; exit 3");
    const failure = yield* Effect.flip(machine.commit());
    assert.strictEqual(failure._tag, "SandboxGitCommandError");
    assert.strictEqual(failure.message, "Git validation or commit hooks rejected the commit.");
    assert.strictEqual(failure._tag === "SandboxGitCommandError" && failure.diagnostics, "API_TOKEN=[REDACTED]\nlint failed");
    assert.strictEqual(machine.commits(), 1);
  }).pipe(Effect.scoped));

  it.effect("returns the commit that the hooks leave behind", () => Effect.gen(function* () {
    const machine = yield* commitMachine;
    machine.write("app.ts", "two\n");
    machine.script("hooks/pre-commit", "echo formatted > app.ts; git add app.ts");
    machine.script("hooks/post-commit", "[ -e .git/amended ] || { touch .git/amended; git commit -q --amend --no-verify -m amended; }");
    const { commitSha } = yield* machine.commit();
    assert.strictEqual(machine.read("rev-parse", "HEAD"), commitSha);
    assert.strictEqual(machine.read("log", "-1", "--format=%s"), "amended");
    assert.strictEqual(machine.read("show", "HEAD:app.ts"), "formatted");
    assert.strictEqual(machine.read("status", "--porcelain"), "");
  }).pipe(Effect.scoped));

  it.effect("stops a hook at the time limit, reports what it printed, and can commit afterwards", () => Effect.gen(function* () {
    const machine = yield* commitMachine;
    const realTimeout = execFileSync("which", ["timeout"], { encoding: "utf8" }).trim();
    machine.write("app.ts", "two\n");
    machine.script("bin/timeout", `echo "$1 $2 $3" >> .git/limits\nshift 3\ncase " $* " in *" commit "*) set -- ${realTimeout} -k 5 2 "$@" ;; esac\nexec "$@"`);
    machine.script("hooks/pre-commit", "echo started; sleep 30");
    const failure = yield* Effect.flip(machine.commit());
    assert.strictEqual(failure._tag, "SandboxGitCommandError");
    assert.strictEqual(failure._tag === "SandboxGitCommandError" && failure.diagnostics, "started");
    assert.deepStrictEqual(readFileSync(machine.at("limits"), "utf8").trim().split("\n"), Array(7).fill("-k 5 120"));
    assert.strictEqual(machine.commits(), 1);

    rmSync(machine.at("hooks/pre-commit"));
    assert.isTrue((yield* machine.commit()).committed);
  }).pipe(Effect.scoped));

  it.effect("fails with only the message of the Git command that failed", () => Effect.gen(function* () {
    const machine = yield* commitMachine;
    machine.write("app.ts", "two\n");
    machine.write(".git/index.lock", "");
    const failure = yield* Effect.flip(machine.commit());
    assert.strictEqual(failure._tag, "SandboxGitError");
    assert.match(failure.message, /^fatal: Unable to create '.*index\.lock': File exists\./);
    assert.strictEqual(machine.commits(), 1);
  }).pipe(Effect.scoped));

  it.effect("reuses the commit when the connection was lost after it was made", () => Effect.gen(function* () {
    const machine = yield* commitMachine;
    machine.write("app.ts", "two\n");
    assert.strictEqual((yield* Effect.flip(machine.commit({ loseReply: true })))._tag, "SandboxError");
    assert.strictEqual(machine.commits(), 2);
    assert.deepStrictEqual(yield* machine.commit(), {
      committed: false,
      commitSha: machine.read("rev-parse", "HEAD"),
      diagnostics: undefined,
    });
    assert.strictEqual(machine.commits(), 2);
  }).pipe(Effect.scoped));
});

describe("prepareCommit", () => {
  it.effect("stages everything but the artifacts and reads the change in one sandbox command, whatever the files are called", () => Effect.gen(function* () {
    const path = yield* committedRepo;
    const names = ["-dash.txt", "line\nbreak.txt", "quote's \"two\".txt", "späce ü.txt"];
    writeFileSync(join(path, "app.ts"), "one\ntwo\n");
    for (const name of names) writeFileSync(join(path, name), "new\n");
    mkdirSync(join(path, ".autopr/artifacts"), { recursive: true });
    writeFileSync(join(path, ".autopr/artifacts/shot.txt"), "shot\n");
    const status = git(path, "status", "--porcelain").trim();

    const prepared = yield* prepare(path);

    assert.sameMembers(staged(path), ["app.ts", ...names]);
    assert.deepStrictEqual(prepared, {
      branch: "autopr/fix",
      hasChanges: true,
      status,
      diff: `${git(path, "diff", "--cached", "--stat").trim()}\n${git(path, "diff", "--cached").trim()}`,
      recentSubjects: "feat: first",
      diagnostics: undefined,
    });
  }).pipe(Effect.scoped));

  it.effect("keeps what Git prints to stderr out of the values it reads", () => Effect.gen(function* () {
    const path = yield* committedRepo;
    const trace = { GIT_TRACE: "1" };
    const clean = yield* prepare(path, trace);
    assert.deepInclude(clean, { branch: "autopr/fix", hasChanges: false, status: "" });

    writeFileSync(join(path, "app.ts"), "two\n");
    const prepared = yield* prepare(path, trace);
    assert.deepInclude(prepared, { branch: "autopr/fix", status: "M app.ts", recentSubjects: "feat: first" });
    assert.notInclude(prepared.diff, "trace:");
  }).pipe(Effect.scoped));

  it.effect("stages nothing on another branch or a detached HEAD", () => Effect.gen(function* () {
    const path = yield* committedRepo;
    writeFileSync(join(path, "app.ts"), "two\n");
    git(path, "checkout", "-qb", "other");
    assert.strictEqual((yield* prepare(path)).branch, "other");
    git(path, "checkout", "-q", "--detach");
    assert.strictEqual((yield* prepare(path)).branch, "");
    assert.deepStrictEqual(staged(path), []);
  }).pipe(Effect.scoped));

  it.effect("prepares the first commit of a repository without a log", () => Effect.gen(function* () {
    const path = yield* localRepo;
    writeFileSync(join(path, "app.ts"), "one\n");
    const prepared = yield* prepare(path);
    assert.deepInclude(prepared, { hasChanges: true, status: "?? app.ts", recentSubjects: "" });
    assert.include(prepared.diff, "+one");
  }).pipe(Effect.scoped));

  it.effect("reports whitespace errors with only the lines Git flagged", () => Effect.gen(function* () {
    const path = yield* committedRepo;
    writeFileSync(join(path, "app.ts"), "one \n");
    const failure = yield* Effect.flip(prepare(path));
    assert.strictEqual(failure._tag, "SandboxGitCommandError");
    assert.strictEqual(failure.message, "Git validation found whitespace or conflict-marker errors.");
    assert.strictEqual(failure._tag === "SandboxGitCommandError" && failure.diagnostics, "app.ts:1: trailing whitespace.\n+one");
  }).pipe(Effect.scoped));

  it.effect("fails with only the message of the Git command that failed", () => Effect.gen(function* () {
    const path = yield* committedRepo;
    writeFileSync(join(path, "app.ts"), "two\n");
    writeFileSync(join(path, ".git/index.lock"), "");
    const failure = yield* Effect.flip(prepare(path));
    assert.strictEqual(failure._tag, "SandboxGitError");
    assert.match(failure.message, /^fatal: Unable to create '.*index\.lock': File exists\./);
  }).pipe(Effect.scoped));

  it.effect("says nothing about partial output when the script times out", () => Effect.gen(function* () {
    const sandbox = fakeSandbox(() => ({ exitCode: 124 }));
    const failure = yield* openWorktree.pipe(
      Effect.flatMap((repo) => prepareCommit(repo, "autopr/fix")),
      Effect.flip,
      Effect.provide(sandbox.layer()),
    );
    assert.strictEqual(failure.message, "Sandbox Git command failed.");
  }));

  it.effect("still validates after a patch that is huge or holds NUL bytes", () => Effect.gen(function* () {
    const path = yield* committedRepo;
    writeFileSync(join(path, ".gitattributes"), "*.bin diff\n");
    writeFileSync(join(path, "a.bin"), "\0\0\x1e\0check\x000\0\n");
    writeFileSync(join(path, "big.txt"), "x".repeat(80).concat("\n").repeat(200_000));
    const prepared = yield* prepare(path);
    assert.include(prepared.diff, "+\x1echeck0");
    assert.isAbove(prepared.diff.length, 100_000);
    assert.isBelow(prepared.diff.length, 250_000);

    writeFileSync(join(path, "z.txt"), "bad \n");
    assert.strictEqual((yield* Effect.flip(prepare(path)))._tag, "SandboxGitCommandError");
  }).pipe(Effect.scoped));
});

describe("branch naming", () => {
  it.effect("uses the generated name without a thread suffix and skips names other threads hold", () => {
    const sandbox = fakeSandbox((command) => {
      if (command === "git branch --show-current") return { stdout: "autopr/new-thread-8a581f31e2\n" };
      if (command.startsWith("git for-each-ref")) return { stdout: "main\nautopr/new-thread-8a581f31e2\n" };
      return {};
    });
    return Effect.gen(function* () {
      const repo = yield* openWorktree;
      const rename = (takenBranches: string[]) => renameBranch(repo, {
        expectedBranch: "autopr/new-thread-8a581f31e2",
        preferredBranch: "autopr/align-ui-with-theme",
        githubToken: Redacted.make("secret-token"),
        takenBranches,
      });
      assert.deepStrictEqual(yield* rename([]), { branch: "autopr/align-ui-with-theme" });
      assert.deepStrictEqual(yield* rename(["autopr/Align-UI-With-Theme"]), { branch: "autopr/align-ui-with-theme-2" });
    }).pipe(Effect.provide(sandbox.layer()));
  });
});

const token = "ghs_madeUpTokenForLocalTestsOnly";
const ASK_FOR_TOKEN = `"$GIT_ASKPASS" "Password for 'https://x-access-token@github.com': "`;
const CREDENTIAL_DIRECTORY = /\/tmp\/autopr-git-auth-[0-9a-f-]+/;

const READ_TOKEN_EVERYWHERE = `
cd "$(git rev-parse --absolute-git-dir)"
${ASK_FOR_TOKEN} > askpass-answer
stat -c '%a %n' "\${GIT_ASKPASS%/*}" "\${GIT_ASKPASS%/*}"/* > modes
cat > hook-input
env > hook-env
pid=$$
while [ "$pid" -gt 1 ] && [ "$pid" != ${process.pid} ]; do
  echo "$pid" >> ancestors
  cat "/proc/$pid/cmdline" "/proc/$pid/environ" >> ancestor-text 2>/dev/null
  if [ "$pid" != $$ ] && [ -f "/proc/$pid/fd/0" ]; then cat "/proc/$pid/fd/0" >> ancestor-input; echo read >> ancestor-reads; fi
  pid=$(awk '/^PPid/{print $2}' "/proc/$pid/status")
done`;

function assertOnlyAskpassAnswers(at: (name: string) => string) {
  const read = (name: string) => readFileSync(at(name), "utf8");
  assert.strictEqual(read("askpass-answer").trim(), token);
  assert.deepStrictEqual(read("modes").trim().split("\n").map((line) => line.replace(CREDENTIAL_DIRECTORY, "")), ["700 ", "700 /askpass", "600 /credential"]);
  assert.include(read("ancestor-reads"), "read");
  assert.isAbove(read("ancestors").split("\n").length, 4);
  for (const name of ["hook-input", "hook-env", "ancestor-text", "ancestor-input"]) assert.notInclude(read(name), token, name);
}

const pushMachine = (branch = "autopr/fix") => Effect.map(committedRepo, (path) => {
  const at = (name: string) => join(path, ".git", name);
  const remote = at("remote.git");
  git(path, "init", "-q", "--bare", remote);
  git(path, "remote", "add", "origin", remote);
  if (branch !== "autopr/fix") git(path, "branch", "-m", branch);
  mkdirSync(at("bin"));
  const script = (name: string, body: string) => writeFileSync(at(name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const commit = (message: string) => {
    git(path, "commit", "-q", "--allow-empty", "-m", message);
    return git(path, "rev-parse", "HEAD").trim();
  };
  const remoteHead = (name = branch, repository = remote) =>
    spawnSync("git", ["rev-parse", "--verify", "-q", `refs/heads/${name}`], { cwd: repository, encoding: "utf8" }).stdout.trim();
  const config = (key: string) => spawnSync("git", ["config", "--get", key], { cwd: path, encoding: "utf8" }).stdout.trim();

  const leftovers: string[] = [];
  const sandbox = fakeSandbox((command, { cwd, stdin }) => {
    const input = join(tmpdir(), `autopr-push-stdin-${crypto.randomUUID()}`);
    writeFileSync(input, stdin ?? "", { mode: 0o600 });
    const result = spawnSync("bash", ["-c", '{ rm -f -- "$0"; (exec sh -c "$1"); } < "$0"', input, `bash -c '${command.replaceAll("'", "'\\''")}'`], {
      cwd,
      encoding: "utf8",
      timeout: 20_000,
      env: { ...process.env, PATH: `${at("bin")}:${process.env.PATH}`, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
    });
    const directory = CREDENTIAL_DIRECTORY.exec(command)?.[0];
    if (directory && existsSync(directory)) leftovers.push(directory);
    return { exitCode: result.status ?? 124, stdout: result.stdout, stderr: result.stderr };
  });
  const onMachine = <A, E>(use: (repo: SandboxRepo) => Effect.Effect<A, E>) =>
    openSandboxRepo({ sandboxId: "sandbox-1", path }).pipe(
      Effect.flatMap(use),
      Effect.tap(() => Effect.sync(() => assert.deepStrictEqual(leftovers, []))),
      Effect.tapError(() => Effect.sync(() => assert.deepStrictEqual(leftovers, []))),
      Effect.provide(sandbox.layer()),
    );
  const push = (target?: Parameters<typeof pushBranchIfNeeded>[1]["target"]) =>
    onMachine((repo) => pushBranchIfNeeded(repo, { githubToken: Redacted.make(token), target }));
  const status = (options: Partial<Parameters<typeof readThreadGitStatus>[1]> = {}) =>
    onMachine((repo) => readThreadGitStatus(repo, {
      baseBranch: branch,
      repositoryUrl: remote,
      refreshRemote: true,
      githubToken: Redacted.make(token),
      ...options,
    }));
  return { path, at, remote, script, commit, remoteHead, config, sandbox, onMachine, push, status };
});

const target = (remoteUrl: string, remoteBranch: string) => ({ remoteUrl, remoteBranch, canPush: true, isFork: true });

describe("push", () => {
  it.effect("publishes a new branch and its upstream with one command that never names the token", () => Effect.gen(function* () {
    const machine = yield* pushMachine();
    const commitSha = machine.commit("feat: second");

    assert.deepStrictEqual(yield* machine.push(), { commitSha, remoteSha: commitSha, pushed: true, alreadyPushed: false });

    assert.strictEqual(machine.remoteHead(), commitSha);
    assert.strictEqual(git(machine.path, "rev-parse", "--abbrev-ref", "@{upstream}").trim(), "origin/autopr/fix");
    assert.strictEqual(machine.sandbox.commands.length, 1);
    assert.notInclude(machine.sandbox.commands[0]!.command, token);
    assert.strictEqual(machine.sandbox.uploaded.size, 0);
  }).pipe(Effect.scoped));

  it.effect("does not push a commit that is already on the remote", () => Effect.gen(function* () {
    const machine = yield* pushMachine();
    const commitSha = machine.commit("feat: second");
    git(machine.path, "push", "-q", "origin", "HEAD");
    machine.script("hooks/pre-push", "exit 1");
    assert.deepStrictEqual(yield* machine.push(), { commitSha, remoteSha: commitSha, pushed: false, alreadyPushed: true });
  }).pipe(Effect.scoped));

  it.effect("keeps unusual characters in branch names and remote URLs literal", () => Effect.gen(function* () {
    const branch = "it's/$HOME;$(id)&\"ü\"`id`%s";
    const machine = yield* pushMachine(branch);
    const commitSha = machine.commit("feat: second");
    yield* machine.push();
    assert.strictEqual(machine.remoteHead(), commitSha);
    assert.strictEqual(machine.config(`branch.${branch}.remote`), "origin");
    assert.strictEqual(machine.config(`branch.${branch}.merge`), `refs/heads/${branch}`);

    const fork = machine.at("fork's $(id) \"x\".git");
    git(machine.path, "init", "-q", "--bare", fork);
    yield* machine.push(target(fork, `fork-${branch}`));
    assert.strictEqual(machine.remoteHead(`fork-${branch}`, fork), commitSha);
  }).pipe(Effect.scoped));

  it.effect("pushes to a pull request's own remote and branch, records it and sets no upstream", () => Effect.gen(function* () {
    const machine = yield* pushMachine();
    const fork = machine.at("fork.git");
    git(machine.path, "init", "-q", "--bare", fork);
    const recorded = () => git(machine.path, "rev-parse", "refs/remotes/autopr-pushed/patch-1").trim();
    const commitSha = machine.commit("feat: second");

    assert.deepInclude(yield* machine.push(target(fork, "patch-1")), { commitSha, pushed: true });
    assert.strictEqual(machine.remoteHead("patch-1", fork), commitSha);
    assert.strictEqual(machine.remoteHead(), "");
    assert.strictEqual(recorded(), commitSha);
    assert.strictEqual(machine.config("branch.autopr/fix.remote"), "");

    git(machine.path, "update-ref", "-d", "refs/remotes/autopr-pushed/patch-1");
    assert.deepInclude(yield* machine.push(target(fork, "patch-1")), { commitSha, alreadyPushed: true });
    assert.strictEqual(recorded(), commitSha);
  }).pipe(Effect.scoped));

  it.effect("runs nothing on the machine without push access", () => Effect.gen(function* () {
    const machine = yield* pushMachine();
    const fork = yield* Effect.flip(machine.push({ ...target(machine.remote, "patch-1"), canPush: false }));
    assert.match(fork.message, /^Your GitHub account cannot push to this fork's pull request branch\./);
    const own = yield* Effect.flip(machine.push({ ...target(machine.remote, "patch-1"), canPush: false, isFork: false }));
    assert.strictEqual(own.message, "Your GitHub account cannot push to this pull request branch.");
    assert.strictEqual(machine.sandbox.commands.length, 0);
  }).pipe(Effect.scoped));

  it.effect("refuses a detached HEAD, and reports Git's own message without a commit", () => Effect.gen(function* () {
    const machine = yield* pushMachine();
    git(machine.path, "checkout", "-q", "--detach");
    const detached = yield* Effect.flip(machine.push());
    assert.strictEqual(detached._tag, "SandboxGitError");
    assert.strictEqual(detached.message, "The sandbox repository is not on a named branch.");
    git(machine.path, "checkout", "-q", "--orphan", "empty");
    const unborn = yield* Effect.flip(machine.push());
    assert.strictEqual(unborn._tag, "SandboxGitError");
    assert.include(unborn.message, "ambiguous argument 'refs/heads/empty'");
  }).pipe(Effect.scoped));

  it.effect("reports a diverged remote branch and leaves it alone", () => Effect.gen(function* () {
    const machine = yield* pushMachine();
    const theirs = machine.commit("feat: theirs");
    git(machine.path, "push", "-q", "origin", "HEAD");
    git(machine.path, "reset", "-q", "--hard", "HEAD^");
    machine.commit("feat: ours");
    const failure = yield* Effect.flip(machine.push());
    assert.strictEqual(failure._tag, "SandboxGitCommandError");
    assert.strictEqual(failure.message, "Could not push the thread branch.");
    assert.include(failure._tag === "SandboxGitCommandError" ? failure.diagnostics : "", "[rejected]");
    assert.strictEqual(machine.remoteHead(), theirs);
    assert.strictEqual(machine.config("branch.autopr/fix.remote"), "");
  }).pipe(Effect.scoped));

  it.effect("reports a hook that refuses, with a token it prints redacted", () => Effect.gen(function* () {
    const machine = yield* pushMachine();
    machine.script("hooks/pre-push", `echo "tests failed with $(${ASK_FOR_TOKEN})"; exit 1`);
    const failure = yield* Effect.flip(machine.push());
    assert.strictEqual(failure._tag, "SandboxGitCommandError");
    assert.strictEqual(failure.message, "Could not push the thread branch.");
    assert.include(failure._tag === "SandboxGitCommandError" ? failure.diagnostics : "", "tests failed with [REDACTED]");
    assert.strictEqual(machine.remoteHead(), "");
  }).pipe(Effect.scoped));

  it.effect("reports a remote it cannot read", () => Effect.gen(function* () {
    const machine = yield* pushMachine();
    rmSync(machine.remote, { recursive: true });
    const failure = yield* Effect.flip(machine.push());
    assert.strictEqual(failure._tag, "SandboxGitCommandError");
    assert.strictEqual(failure.message, "Could not inspect the remote branch.");
    assert.include(failure._tag === "SandboxGitCommandError" ? failure.diagnostics : "", "does not appear to be a git repository");
  }).pipe(Effect.scoped));

  it.effect("cleans up on the machine when the workspace is missing", () => Effect.gen(function* () {
    const machine = yield* pushMachine();
    rmSync(machine.path, { recursive: true });
    const failure = yield* Effect.flip(machine.push());
    assert.strictEqual(failure._tag, "SandboxGitError");
    assert.include(failure.message, "No such file or directory");
  }).pipe(Effect.scoped));

  it.effect("fails when the remote does not hold the commit after the push", () => Effect.gen(function* () {
    const machine = yield* pushMachine();
    const commitSha = machine.commit("feat: second");
    machine.script("remote.git/hooks/post-receive", "git update-ref -d refs/heads/autopr/fix");
    const failure = yield* Effect.flip(machine.push());
    assert.strictEqual(failure._tag, "SandboxGitCommandError");
    assert.strictEqual(failure.message, "Git did not publish the expected thread commit.");
    assert.strictEqual(failure._tag === "SandboxGitCommandError" && failure.diagnostics, `Expected ${commitSha}, found no remote branch.`);
  }).pipe(Effect.scoped));

  it.effect("publishes the commit it inspected when the branch moves before the push", () => Effect.gen(function* () {
    const machine = yield* pushMachine();
    const commitSha = machine.commit("feat: inspected");
    machine.script("move-branch", `git -C "$(git rev-parse --show-toplevel)" -c user.name=a -c user.email=a@b commit -q --allow-empty -m moved >&2\nexec git-upload-pack "$@"`);
    git(machine.path, "config", "remote.origin.uploadpack", `'${machine.at("move-branch").replaceAll("'", "'\\''")}'`);
    assert.deepStrictEqual(yield* machine.push(), { commitSha, remoteSha: commitSha, pushed: true, alreadyPushed: false });
    assert.strictEqual(machine.remoteHead(), commitSha);
    assert.notStrictEqual(git(machine.path, "rev-parse", "HEAD").trim(), commitSha);
  }).pipe(Effect.scoped));

  it.effect("publishes the branch it read when the machine switches to another one", () => Effect.gen(function* () {
    const machine = yield* pushMachine();
    const commitSha = machine.commit("feat: this branch");
    git(machine.path, "checkout", "-q", "-b", "other");
    const otherSha = machine.commit("feat: other branch");
    git(machine.path, "checkout", "-q", "autopr/fix");
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    machine.script("bin/git", `${realGit} "$@"\ncode=$?\n[ "$1" != branch ] || ${realGit} checkout -q other\nexit $code`);

    assert.deepStrictEqual(yield* machine.push(), { commitSha, remoteSha: commitSha, pushed: true, alreadyPushed: false });
    assert.strictEqual(machine.remoteHead(), commitSha);
    assert.strictEqual(git(machine.path, "rev-parse", "HEAD").trim(), otherSha);
  }).pipe(Effect.scoped));

  it.effect("leaves a hook nothing but the askpass helper to read the token from", () => Effect.gen(function* () {
    const machine = yield* pushMachine();
    machine.script("hooks/pre-push", READ_TOKEN_EVERYWHERE);
    yield* machine.push();
    assertOnlyAskpassAnswers(machine.at);
  }).pipe(Effect.scoped));

  it.effect("does not wait for a program that a hook left running", () => Effect.gen(function* () {
    const machine = yield* pushMachine();
    machine.script("hooks/pre-push", `(cd /; while [ -e "$OLDPWD/.git/config" ] && [ ! -e "$OLDPWD/.git/finished" ]; do sleep 0.1; done) &`);
    assert.isTrue((yield* machine.push()).pushed);
    writeFileSync(machine.at("finished"), "");
  }).pipe(Effect.scoped));

  it.effect("gives each Git command its own time limit", () => Effect.gen(function* () {
    const machine = yield* pushMachine();
    machine.script("bin/timeout", 'echo "$*" >> "$(git rev-parse --absolute-git-dir)/limits"\nshift 3\ncase "$2" in push) exit 124 ;; esac\nexec "$@"');
    const failure = yield* Effect.flip(machine.push());
    assert.strictEqual(failure._tag, "SandboxGitCommandError");
    assert.strictEqual(failure.message, "Could not push the thread branch.");
    const limits = readFileSync(machine.at("limits"), "utf8").trim().split("\n");
    assert.deepStrictEqual(limits.map((line) => line.split(" ").slice(0, 5).join(" ")), [
      "-k 5 120 git branch",
      "-k 5 120 git rev-parse",
      "-k 5 120 git ls-remote",
      "-k 5 120 git push",
    ]);
  }).pipe(Effect.scoped));

  it.effect.each([
    ["the script times out", (): Reply => ({ exitCode: 124 })],
    ["the script is killed", (): Reply => ({ exitCode: 137 })],
    ["the connection drops", (): Reply => { throw new Error("connection lost"); }],
  ] as const)("removes the credentials when %s", ([, reply]) => {
    const sandbox = fakeSandbox(reply);
    return Effect.gen(function* () {
      yield* Effect.flip(pushBranchIfNeeded(yield* openWorktree, { githubToken: Redacted.make(token) }));
      const directory = CREDENTIAL_DIRECTORY.exec(sandbox.commands[0]!.command)?.[0];
      assert.isDefined(directory);
      assert.deepStrictEqual(sandbox.removed, [{ path: directory!, recursive: true }]);
    }).pipe(Effect.provide(sandbox.layer()));
  });
});

describe("thread Git status", () => {
  const behindMachine = Effect.map(pushMachine(), (machine) => {
    const ours = git(machine.path, "rev-parse", "HEAD").trim();
    const theirs = machine.commit("feat: theirs");
    git(machine.path, "push", "-q", "-u", "origin", "HEAD");
    git(machine.path, "reset", "-q", "--hard", ours);
    git(machine.path, "update-ref", "refs/remotes/origin/autopr/fix", ours);
    writeFileSync(join(machine.path, "app.ts"), "one\ntwo\n");
    return { ...machine, ours, theirs };
  });

  it.effect("fetches and reads everything with one command that never names the token", () => Effect.gen(function* () {
    const machine = yield* behindMachine;
    const names = ["-dash.txt", "line\nbreak.txt", "quote's \"two\".txt", "\x1espäce ü "];
    for (const name of names) writeFileSync(join(machine.path, name), "new\n");
    git(machine.path, "remote", "set-url", "origin", "/nowhere");

    const status = yield* machine.status();

    assert.deepInclude(status, {
      kind: "uncommitted",
      currentBranch: "autopr/fix",
      remoteStatus: "available",
      remoteError: undefined,
      aheadCount: 0,
      behindCount: 1,
      aheadOfBaseCount: 0,
      localHeadSha: machine.ours,
      remoteHeadSha: machine.theirs,
    });
    assert.sameMembers(status.changedFiles.map((file) => file.path), ["app.ts", ...names]);
    assert.deepInclude(status.changedFiles.find((file) => file.path === "app.ts"), { additions: 1, deletions: 0 });
    assert.strictEqual(machine.config("remote.origin.url"), machine.remote);
    assert.strictEqual(machine.sandbox.commands.length, 1);
    assert.notInclude(machine.sandbox.commands[0]!.command, token);
    assert.strictEqual(machine.sandbox.uploaded.size, 0);
  }).pipe(Effect.scoped));

  describe("on a repository with other branches", () => {
    const busyMachine = Effect.map(pushMachine(), (machine) => {
      const elsewhere = `file://${machine.remote}`;
      const publish = (name: string, commitSha = machine.commit(`feat: ${name}`)) => {
        git(machine.path, "push", "-q", "-f", elsewhere, `${commitSha}:refs/heads/${name}`);
        return commitSha;
      };
      const unpublish = (name: string) => git(machine.remote, "update-ref", "-d", `refs/heads/${name}`);
      const known = () => Object.fromEntries(
        git(machine.path, "for-each-ref", "--format=%(refname:lstrip=3) %(objectname)", "refs/remotes/origin").trim().split("\n").filter(Boolean).map((line) => line.split(" ")),
      ) as Record<string, string>;
      const start = git(machine.path, "rev-parse", "HEAD").trim();
      const main = publish("main", start);
      git(machine.path, "fetch", "-q", "origin", "main");
      const other = publish("other");
      git(machine.path, "reset", "-q", "--hard", start);
      return { ...machine, start, main, other, publish, unpublish, known, status: () => machine.status({ baseBranch: "main" }) };
    });

    it.effect("downloads the base and the upstream, and none of the others", () => Effect.gen(function* () {
      const machine = yield* busyMachine;
      const main = machine.publish("main");
      assert.deepInclude(yield* machine.status(), { remoteStatus: "available", hasUpstream: false, aheadOfBaseCount: 0 });
      assert.deepStrictEqual(machine.known(), { main });

      machine.commit("feat: ours");
      yield* machine.push();
      git(machine.path, "update-ref", "-d", "refs/remotes/origin/autopr/fix");
      const theirs = machine.publish("autopr/fix");
      git(machine.path, "reset", "-q", "--hard", "HEAD^");
      assert.deepInclude(yield* machine.status(), { kind: "behind", behindCount: 1, remoteHeadSha: theirs });
      assert.deepStrictEqual(machine.known(), { main, "autopr/fix": theirs });
    }).pipe(Effect.scoped));

    it.effect("follows a branch the machine already has, and forgets one deleted on the remote", () => Effect.gen(function* () {
      const machine = yield* busyMachine;
      git(machine.path, "fetch", "-q", "origin");
      const moved = machine.publish("other", machine.publish("scratch"));
      machine.unpublish("scratch");
      assert.strictEqual((yield* machine.status()).remoteStatus, "available");
      assert.deepStrictEqual(machine.known(), { main: machine.main, other: moved });

      machine.unpublish("other");
      machine.unpublish("main");
      assert.strictEqual((yield* machine.status()).remoteStatus, "available");
      assert.deepStrictEqual(machine.known(), {});
    }).pipe(Effect.scoped));

    it.effect("reads an upstream that was deleted on the remote as gone", () => Effect.gen(function* () {
      const machine = yield* busyMachine;
      machine.commit("feat: ours");
      yield* machine.push();
      machine.unpublish("autopr/fix");
      for (const _ of [1, 2]) {
        assert.deepInclude(yield* machine.status(), { remoteStatus: "available", aheadCount: null, aheadOfBaseCount: 1, remoteHeadSha: undefined });
      }
    }).pipe(Effect.scoped));

    it.effect("replaces a branch by one whose name starts with it", () => Effect.gen(function* () {
      const machine = yield* busyMachine;
      machine.publish("team");
      git(machine.path, "fetch", "-q", "origin", "team");
      machine.unpublish("team");
      const nested = machine.publish("team/it's-$(id)&%");
      git(machine.path, "config", "branch.autopr/fix.remote", "origin");
      git(machine.path, "config", "branch.autopr/fix.merge", "refs/heads/team/it's-$(id)&%");
      assert.deepInclude(yield* machine.status(), { remoteStatus: "available", remoteHeadSha: nested });
      assert.deepStrictEqual(machine.known(), { main: machine.main, "team/it's-$(id)&%": nested });
    }).pipe(Effect.scoped));

    it.effect("fetches what a repository with its own fetch settings asks for", () => Effect.gen(function* () {
      const machine = yield* busyMachine;
      git(machine.path, "config", "--add", "remote.origin.fetch", "+refs/heads/other:refs/remotes/origin/copied");
      assert.strictEqual((yield* machine.status()).remoteStatus, "available");
      assert.deepStrictEqual(machine.known(), { main: machine.main, other: machine.other, copied: machine.other });
    }).pipe(Effect.scoped));

    it.effect("fetches everything on a machine that already has more than a hundred branches", () => Effect.gen(function* () {
      const machine = yield* busyMachine;
      const track = (count: number) => {
        git(machine.path, "push", "-q", machine.remote, ...Array.from({ length: count }, (_, index) => `${machine.start}:refs/heads/topic/${index}`));
        git(machine.path, "fetch", "-q", "origin", "+refs/heads/topic/*:refs/remotes/origin/topic/*");
      };
      track(99);
      yield* machine.status();
      assert.isUndefined(machine.known().other);
      track(100);
      yield* machine.status();
      assert.strictEqual(machine.known().other, machine.other);
    }).pipe(Effect.scoped));

    it.effect("pulls the thread's branch without downloading the others", () => Effect.gen(function* () {
      const machine = yield* busyMachine;
      machine.commit("feat: ours");
      yield* machine.push();
      const theirs = machine.publish("autopr/fix");
      git(machine.path, "reset", "-q", "--hard", "HEAD^");
      const main = machine.publish("main", theirs);
      const pulled = yield* machine.onMachine((repo) => pullBranch(
        { ...repo, withGitAuth: (_token, use) => use({}) },
        { branch: "autopr/fix", githubToken: Redacted.make(token) },
      ));
      assert.deepStrictEqual(pulled, { branch: "autopr/fix", commitSha: theirs });
      assert.deepStrictEqual(machine.known(), { main, "autopr/fix": theirs });
    }).pipe(Effect.scoped));
  });

  it.effect("still reports local changes when the fetch fails, with a token it prints redacted", () => Effect.gen(function* () {
    const machine = yield* behindMachine;
    machine.script("upload-pack", `echo "refused $(${ASK_FOR_TOKEN})" >&2; exit 1`);
    git(machine.path, "config", "remote.origin.uploadpack", `'${machine.at("upload-pack").replaceAll("'", "'\\''")}'`);

    const status = yield* machine.status();

    assert.deepInclude(status, { kind: "remote_unavailable", remoteStatus: "unavailable", behindCount: null, aheadOfBaseCount: null });
    assert.deepStrictEqual(status.changedFiles.map((file) => file.path), ["app.ts"]);
    assert.strictEqual(status.remoteError?.code, "GIT_REMOTE_FETCH_FAILED");
    assert.match(status.remoteError?.message ?? "", /^refused \[REDACTED\]\n/);
    assert.strictEqual(machine.sandbox.commands.length, 1);
  }).pipe(Effect.scoped));

  it.effect("reads the working tree again without the token when the script dies during the fetch", () => Effect.gen(function* () {
    const path = yield* committedRepo;
    git(path, "remote", "add", "origin", "/nowhere");
    writeFileSync(join(path, "app.ts"), "two\n");
    const inputs: Array<string | undefined> = [];
    const sandbox = fakeSandbox((command, { cwd, stdin }) => {
      inputs.push(stdin);
      if (inputs.length === 1) return { exitCode: 124 };
      const result = spawnSync("sh", ["-c", command], { cwd, encoding: "utf8" });
      return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
    });
    const status = yield* openSandboxRepo({ sandboxId: "sandbox-1", path }).pipe(
      Effect.flatMap((repo) => readThreadGitStatus(repo, {
        baseBranch: "main", repositoryUrl: "/nowhere", refreshRemote: true, githubToken: Redacted.make(token),
      })),
      Effect.provide(sandbox.layer()),
    );
    assert.deepInclude(status, {
      kind: "remote_unavailable",
      remoteError: { code: "GIT_REMOTE_FETCH_FAILED", message: "Sandbox Git command failed." },
    });
    assert.deepStrictEqual(status.changedFiles.map((file) => file.path), ["app.ts"]);
    assert.deepStrictEqual(inputs, [token, undefined]);
    const directory = CREDENTIAL_DIRECTORY.exec(sandbox.commands[0]!.command)?.[0];
    assert.deepStrictEqual(sandbox.removed, [{ path: directory!, recursive: true }]);
    assert.notMatch(sandbox.commands[1]!.command, CREDENTIAL_DIRECTORY);
  }).pipe(Effect.scoped));

  it.effect("leaves a program the fetch starts nothing but the askpass helper, and one the status starts nothing at all", () => Effect.gen(function* () {
    const machine = yield* behindMachine;
    machine.script("hooks/reference-transaction", `[ ! -e "$(git rev-parse --absolute-git-dir)/ancestors" ] || exit 0\n${READ_TOKEN_EVERYWHERE}`);
    machine.script("filter", 'echo "askpass=$GIT_ASKPASS" >> "$(git rev-parse --absolute-git-dir)/filter-env"\nls -d /tmp/autopr-git-auth-* >> "$(git rev-parse --absolute-git-dir)/filter-env" 2>/dev/null\ncat');
    git(machine.path, "config", "filter.spy.clean", `'${machine.at("filter").replaceAll("'", "'\\''")}'`);
    writeFileSync(machine.at("info/attributes"), "*.ts filter=spy\n");

    assert.strictEqual((yield* machine.status()).behindCount, 1);

    assertOnlyAskpassAnswers(machine.at);
    const directory = CREDENTIAL_DIRECTORY.exec(machine.sandbox.commands[0]!.command)![0];
    const seen = readFileSync(machine.at("filter-env"), "utf8");
    assert.match(seen, /^askpass=$/m);
    assert.notInclude(seen, directory);
  }).pipe(Effect.scoped));

  it.effect("does not wait for a program that a hook left running during the fetch", () => Effect.gen(function* () {
    const machine = yield* behindMachine;
    machine.script("hooks/reference-transaction", `(cd /; while [ -e "$OLDPWD/.git/config" ] && [ ! -e "$OLDPWD/.git/finished" ]; do sleep 0.1; done) &`);
    assert.strictEqual((yield* machine.status()).remoteStatus, "available");
    writeFileSync(machine.at("finished"), "");
  }).pipe(Effect.scoped));

  it.effect("fetches the remote the branch tracks, and leaves origin's address alone", () => Effect.gen(function* () {
    const machine = yield* pushMachine();
    const fork = machine.at("fork.git");
    git(machine.path, "init", "-q", "--bare", fork);
    git(machine.path, "remote", "add", "fork", fork);
    git(machine.path, "push", "-q", "-u", "fork", "HEAD");
    machine.commit("feat: second");
    const status = yield* machine.status({ repositoryUrl: "/nowhere" });
    assert.deepInclude(status, { kind: "ahead", remoteStatus: "available", aheadCount: 1, aheadOfBaseCount: 1 });
    assert.strictEqual(machine.config("remote.origin.url"), machine.remote);
  }).pipe(Effect.scoped));

  it.effect("needs no token to fetch, and fetches nothing unless asked", () => Effect.gen(function* () {
    const machine = yield* behindMachine;
    assert.deepInclude(yield* machine.status({ refreshRemote: false }), { remoteStatus: "not_requested", behindCount: 0, remoteCheckedAt: undefined });
    assert.deepInclude(yield* machine.status({ githubToken: undefined }), { remoteStatus: "available", behindCount: 1 });
    for (const { command } of machine.sandbox.commands) assert.notMatch(command, CREDENTIAL_DIRECTORY);
  }).pipe(Effect.scoped));

  it.effect("reports a folder that is missing or holds no repository, and fails on one Git cannot read", () => Effect.gen(function* () {
    const machine = yield* pushMachine();
    writeFileSync(machine.at("index"), "junk");
    const failure = yield* Effect.flip(machine.status());
    assert.include(failure.message, "index file");
    rmSync(join(machine.path, ".git"), { recursive: true });
    assert.deepInclude(yield* machine.status(), { kind: "not_repository", isRepo: false });
    rmSync(machine.path, { recursive: true });
    assert.deepInclude(yield* machine.status(), { kind: "not_repository", isRepo: false });
  }).pipe(Effect.scoped));
});

describe("ephemeral Git credentials", () => {
  it.effect("keep the token out of the Git process environment and are removed afterwards", () => {
    const sandbox = fakeSandbox();
    const token = "test-token-must-not-be-in-proc-environ";
    return Effect.gen(function* () {
      const repo = yield* openWorktree;
      const env = yield* repo.withGitAuth(Redacted.make(token), Effect.succeed);

      assert.notInclude(JSON.stringify(env), token);
      assert.strictEqual(env.GIT_TERMINAL_PROMPT, "0");
      assert.include([...sandbox.uploaded.values()], token);
      assert.strictEqual(sandbox.removed.length, 1);
      assert.match(sandbox.removed[0]!.path, /^\/tmp\/autopr-git-auth-/);
      assert.isTrue(sandbox.removed[0]!.recursive);
    }).pipe(Effect.provide(sandbox.layer()));
  });

  it.effect("give the server's token to Git only for github.com, whatever the remote URL or the agent's own GitHub login says", () => {
    const sandbox = fakeSandbox();
    const token = "ghs_installation_token";
    return Effect.gen(function* () {
      const repo = yield* openWorktree;
      const passwords = yield* repo.withGitAuth(Redacted.make(token), (env) => Effect.sync(() => {
        const directory = env.GIT_ASKPASS!.slice(0, env.GIT_ASKPASS!.lastIndexOf("/"));
        mkdirSync(directory, { recursive: true });
        for (const [path, contents] of sandbox.uploaded) writeFileSync(path, contents, { mode: 0o700 });
        const fill = (url: string) => {
          const result = spawnSync("git", ["credential", "fill"], {
            cwd: directory,
            encoding: "utf8",
            input: `url=${url}\n\n`,
            env: { PATH: process.env.PATH, ...env, GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: "1" },
          });
          return result.status === 0 ? /^password=(.*)$/m.exec(result.stdout)?.[1] : undefined;
        };
        const globalConfig = `${directory}/gitconfig`;
        writeFileSync(globalConfig, "[credential \"https://github.com\"]\n\thelper = \"!f() { echo username=agent; echo password=agent-turn-login; }; f\"\n");
        const ask = (prompt: string) => spawnSync(env.GIT_ASKPASS!, [prompt], { encoding: "utf8" }).stdout || undefined;
        try {
          return [
            ask("Password for 'https://x-access-token@github.com/@evil.example': "),
            ask("Password for 'https://x-access-token@github.com'@evil.example': "),
            fill("https://github.com/acme/widget.git"),
            fill("https://evil.example/acme/widget.git"),
            fill("https://x-access-token%40github.com%2F@evil.example/acme/widget.git"),
            fill("https://x-access-token@github.com%27@evil.example/acme/widget.git"),
            fill("https://github.com.evil.example/acme/widget.git"),
          ];
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      }));
      assert.deepStrictEqual(passwords, [undefined, undefined, token, undefined, undefined, undefined, undefined]);
    }).pipe(Effect.provide(sandbox.layer()));
  });

  it.effect("fail the operation when they cannot be removed", () => {
    const sandbox = fakeSandbox();
    sandbox.failRemoves();
    return Effect.gen(function* () {
      const repo = yield* openWorktree;
      const failure = yield* Effect.flip(repo.withGitAuth(Redacted.make("secret-token"), () => Effect.succeed("done")));
      assert.strictEqual(failure.message, "Could not remove temporary Git credentials.");
    }).pipe(Effect.provide(sandbox.layer()));
  });

  it.effect("are removed when the operation fails", () => {
    const sandbox = fakeSandbox();
    return Effect.gen(function* () {
      const repo = yield* openWorktree;
      const failure = yield* Effect.flip(repo.withGitAuth(Redacted.make("secret-token"), () =>
        Effect.fail(new SandboxError({ reason: new SandboxProviderFailure({ message: "fetch failed" }) }))));
      assert.strictEqual(failure.message, "fetch failed");
      assert.strictEqual(sandbox.removed.length, 1);
    }).pipe(Effect.provide(sandbox.layer()));
  });
});
