import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";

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

import { commitStagedChanges, openSandboxRepo, pullBranch, pushBranchIfNeeded, renameBranch } from "./sandbox-git-server";

const worktree = "/home/.autopr/worktrees/autopr/thread-1";

type Reply = { exitCode?: number; stdout?: string; stderr?: string };

const refused = (operation: string) =>
  Effect.fail(new SandboxError({ reason: new SandboxRefused({ message: `${operation} is not faked.` }) }));

function fakeSandbox(reply: (command: string) => Reply = () => ({}), device?: SandboxHandle["device"]) {
  const commands: Array<{ command: string; cwd: string }> = [];
  const exported: string[] = [];
  const uploaded = new Map<string, string>();
  const removed: Array<{ path: string; recursive?: boolean }> = [];
  let failRemove = false;
  const answer = (command: string, cwd: string) => {
    const bare = command.replace(/^(export [A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|\\')+; )+/, "");
    commands.push({ command: bare, cwd });
    exported.push(command.slice(0, command.length - bare.length));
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
    home: "/home/daytona",
    keepAlive: Effect.void,
    attach: Effect.succeed(sdk),
    ...(device ? { device } : {}),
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
  }));
  return {
    commands,
    exported,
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

describe("an imported pull request on a device", () => {
  const imported = { remoteUrl: "https://github.com/acme/widget.git", remoteBranch: "fix-login", canPush: true };
  const device = { name: "Build box", prime: () => Effect.void, prepareWorktree: () => Effect.die("not used") };
  const remotes = (isFork: boolean, owner?: SandboxHandle["device"]) => {
    let pushed = false;
    const sandbox = fakeSandbox((command) => {
      if (command === "git branch --show-current") return { stdout: "fix-login\n" };
      if (command === "git rev-parse HEAD") return { stdout: `${"c".repeat(40)}\n` };
      if (command.startsWith("git push")) pushed = true;
      if (command.startsWith("git ls-remote") && pushed) return { stdout: `${"c".repeat(40)}\trefs/heads/fix-login\n` };
      return {};
    }, owner);
    return Effect.gen(function* () {
      const repo = yield* openWorktree;
      const options = { githubToken: Redacted.make("secret-token"), target: { ...imported, isFork } };
      yield* pushBranchIfNeeded(repo, options);
      yield* pullBranch(repo, { ...options, branch: "fix-login" });
      return sandbox.commands.flatMap(({ command }) => /^git (?:ls-remote --heads|push|fetch) '([^']+)'/.exec(command)?.[1] ?? []);
    }).pipe(Effect.provide(sandbox.layer()));
  };

  it.effect("talks to the device's own origin, which its sign-in works for", () => Effect.gen(function* () {
    assert.deepStrictEqual(yield* remotes(false, device), ["origin", "origin", "origin", "origin"]);
  }));

  it.effect("reads Git output the same way whatever the owner's settings are", () => Effect.gen(function* () {
    const settings = (owner?: SandboxHandle["device"]) => {
      const sandbox = fakeSandbox(() => ({}), owner);
      return Effect.flatMap(openWorktree, (repo) => repo.git("diff")).pipe(
        Effect.map(() => sandbox.exported[0] ?? ""),
        Effect.provide(sandbox.layer()),
      );
    };
    const onDevice = yield* settings(device);
    for (const setting of ["GIT_CONFIG_COUNT='8'", "GIT_CONFIG_KEY_2='diff.noprefix'", "GIT_CONFIG_VALUE_2='false'", "GIT_CONFIG_KEY_7='log.showSignature'"]) {
      assert.include(onDevice, setting);
    }
    assert.strictEqual(yield* settings(), "");
  }));

  it.effect("uses the pull request's own address for a fork and on a cloud sandbox", () => Effect.gen(function* () {
    const address = Array<string>(4).fill(imported.remoteUrl);
    assert.deepStrictEqual(yield* remotes(true, device), address);
    assert.deepStrictEqual(yield* remotes(false), address);
  }));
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
