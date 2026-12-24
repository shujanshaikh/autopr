import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

import { commitStagedChanges, openSandboxRepo, prepareCommit, pushBranchIfNeeded, renameBranch } from "./sandbox-git-server";

const worktree = "/home/.autopr/worktrees/autopr/thread-1";

type Reply = { exitCode?: number; stdout?: string; stderr?: string };

const refused = (operation: string) =>
  Effect.fail(new SandboxError({ reason: new SandboxRefused({ message: `${operation} is not faked.` }) }));

function fakeSandbox(reply: (command: string) => Reply = () => ({})) {
  const commands: Array<{ command: string; cwd: string }> = [];
  const uploaded = new Map<string, string>();
  const removed: Array<{ path: string; recursive?: boolean }> = [];
  let failRemove = false;
  const answer = (command: string, cwd: string) => {
    const bare = command.replace(/^(export [A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|\\')+; )+/, "");
    commands.push({ command: bare, cwd });
    const { exitCode = 0, stdout = "", stderr = "" } = reply(bare);
    return { exitCode, stdout, stderr };
  };
  const sdk = {
    run: async (command: string, options: { cwd: string }) => answer(command, options.cwd),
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

describe("sandbox commits", () => {
  it.effect("never stages the workspace artifacts directory, even after an agent force-added it", () => {
    const sandbox = fakeSandbox((command) => {
      if (command === "git branch --show-current") return { stdout: "autopr/fix-git-actions\n" };
      if (command === "git diff --cached --name-only") return { stdout: "apps/web/src/app.tsx\n" };
      if (command === "git rev-parse HEAD") return { stdout: `${"b".repeat(40)}\n` };
      return {};
    });
    return Effect.gen(function* () {
      yield* commitStagedChanges(yield* openWorktree, {
        commitMessage: "fix(web): repair worktree commits",
        authorName: "Ada Lovelace",
        authorEmail: "ada@example.com",
      });
      const commands = sandbox.commands.map(({ command }) => command);
      const add = commands.indexOf("git add --all -- . ':(exclude).autopr/artifacts'");
      const reset = commands.indexOf("git reset -q -- '.autopr/artifacts'");
      assert.isAtLeast(add, 0);
      assert.isAbove(reset, add);
      assert.isBelow(reset, commands.findIndex((command) => command.startsWith("git -c")));
    }).pipe(Effect.provide(sandbox.layer()));
  });
});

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

describe("push", () => {
  it.effect("keeps the GitHub token out of push diagnostics", () => {
    const token = "ghs_secretsecretsecretsecretsecret";
    const sandbox = fakeSandbox((command) => {
      if (command === "git branch --show-current") return { stdout: "autopr/fix\n" };
      if (command === "git rev-parse HEAD") return { stdout: `${"c".repeat(40)}\n` };
      if (command.startsWith("git push")) {
        return { exitCode: 128, stderr: `fatal: could not read from https://x-access-token:${token}@github.com/acme/widget.git` };
      }
      return {};
    });
    return Effect.gen(function* () {
      const failure = yield* Effect.flip(pushBranchIfNeeded(yield* openWorktree, { githubToken: Redacted.make(token) }));
      assert.strictEqual(failure._tag, "SandboxGitCommandError");
      assert.notInclude(failure._tag === "SandboxGitCommandError" ? failure.diagnostics ?? "" : "", token);
    }).pipe(Effect.provide(sandbox.layer()));
  });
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
