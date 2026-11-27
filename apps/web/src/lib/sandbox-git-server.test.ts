import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  createSandbox: vi.fn(),
  deleteSandbox: vi.fn(),
}));

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("#/lib/legacy-server-adapters", () => ({ convexMutation: vi.fn() }));
vi.mock("@autopr/agent/sandbox", async (importOriginal) => ({
  ...await importOriginal<typeof import("@autopr/agent/sandbox")>(),
  createSandbox: mocks.createSandbox,
  deleteSandbox: mocks.deleteSandbox,
}));

import {
  commitStagedChanges,
  createProjectSandbox,
  openSandboxRepo,
  prepareCommit,
  pushBranchIfNeeded,
  renameBranch,
  SandboxGitCommandError,
  withEphemeralGitAuth,
} from "./sandbox-git-server";

const worktree = "/home/.autopr/worktrees/autopr/thread-1";

type Reply = { exitCode?: number; stdout?: string; stderr?: string };

/** A sandbox whose commands answer from `reply` and are recorded with their working directory. */
function fakeSandbox(reply: (command: string) => Reply = () => ({})) {
  const commands: Array<{ command: string; cwd: string }> = [];
  const uploaded = new Map<string, string>();
  const runtime = {
    process: { executeCommand: vi.fn().mockResolvedValue({ exitCode: 0 }) },
    fs: {
      uploadFile: vi.fn(async (content: Uint8Array, path: string) => {
        uploaded.set(path, Buffer.from(content).toString("utf8"));
      }),
      deleteFile: vi.fn().mockResolvedValue(undefined),
    },
  };
  const sandbox = {
    id: "sandbox-1",
    runtime,
    run: vi.fn(async (command: string, options: { cwd: string }) => {
      commands.push({ command, cwd: options.cwd });
      const { exitCode = 0, stdout = "", stderr = "" } = reply(command);
      return { ok: exitCode === 0, exitCode, stdout, stderr };
    }),
  };
  mocks.createSandbox.mockResolvedValue(sandbox);
  return { commands, runtime, uploaded };
}

function openWorktree() {
  return openSandboxRepo({ sandboxId: "sandbox-1", sandboxProvider: "daytona", path: worktree });
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("sandbox commits", () => {
  it("stages linked-worktree changes with the Git CLI inside the worktree", async () => {
    const { commands } = fakeSandbox((command) => {
      if (command === "git status --porcelain") return { stdout: " M apps/web/src/app.tsx\n" };
      if (command === "git branch --show-current") return { stdout: "autopr/fix-git-actions\n" };
      return {};
    });

    await expect(prepareCommit(await openWorktree())).resolves.toMatchObject({
      branch: "autopr/fix-git-actions",
      status: "M apps/web/src/app.tsx",
    });
    expect(commands).toContainEqual({ command: "git add --all -- .", cwd: worktree });
  });

  it("restages before committing so a resumed operation repairs an older index", async () => {
    const { commands } = fakeSandbox((command) => {
      if (command === "git branch --show-current") return { stdout: "autopr/fix-git-actions\n" };
      if (command === "git diff --cached --name-only") return { stdout: "apps/web/src/app.tsx\n" };
      if (command === "git rev-parse HEAD") return { stdout: `${"b".repeat(40)}\n` };
      return {};
    });

    await expect(commitStagedChanges(await openWorktree(), {
      commitMessage: "fix(web): repair worktree commits",
      authorName: "Ada Lovelace",
      authorEmail: "ada@example.com",
    })).resolves.toMatchObject({ branch: "autopr/fix-git-actions", commitSha: "b".repeat(40) });

    const order = commands.map(({ command }) => command.split(" ").slice(0, 2).join(" "));
    expect(order.indexOf("git add")).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("git add")).toBeLessThan(order.findIndex((command) => command === "git -c"));
  });
});

describe("branch naming", () => {
  it("renames a temporary branch to a name no local or remote branch uses", async () => {
    const { commands } = fakeSandbox((command) => {
      if (command === "git branch --show-current") return { stdout: "autopr/new-thread-8a581f31e2\n" };
      if (command.startsWith("git for-each-ref")) return { stdout: "main\nautopr/new-thread-8a581f31e2\n" };
      if (command.startsWith("git ls-remote")) {
        return { stdout: `${"a".repeat(40)}\trefs/heads/autopr/fix-git-actions\n` };
      }
      return {};
    });

    await expect(renameBranch(await openWorktree(), {
      expectedBranch: "autopr/new-thread-8a581f31e2",
      preferredBranch: "autopr/fix-git-actions",
      githubToken: "secret-token",
    })).resolves.toEqual({ branch: "autopr/fix-git-actions-2" });
    expect(commands.at(-1)).toEqual({
      command: "git branch -m -- 'autopr/new-thread-8a581f31e2' 'autopr/fix-git-actions-2'",
      cwd: worktree,
    });
  });
});

describe("push", () => {
  it("keeps the GitHub token out of push diagnostics", async () => {
    const token = "ghs_secretsecretsecretsecretsecret";
    fakeSandbox((command) => {
      if (command === "git branch --show-current") return { stdout: "autopr/fix\n" };
      if (command === "git rev-parse HEAD") return { stdout: `${"c".repeat(40)}\n` };
      if (command.startsWith("git push")) {
        return { exitCode: 128, stderr: `fatal: could not read from https://x-access-token:${token}@github.com/acme/widget.git` };
      }
      return {};
    });

    const failure = await pushBranchIfNeeded(await openWorktree(), { githubToken: token }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SandboxGitCommandError);
    expect((failure as SandboxGitCommandError).diagnostics).not.toContain(token);
  });
});

describe("project sandbox creation", () => {
  it.each(["daytona", "e2b"] as const)("deletes the unbound %s sandbox when cloning fails", async (sandboxProvider) => {
    fakeSandbox((command) => command.startsWith("git clone")
      ? { exitCode: 128, stderr: "Repository not found" }
      : {});

    await expect(createProjectSandbox({
      projectId: "project-1",
      cloneUrl: "https://github.com/owner/repo.git",
      githubToken: "test-token",
      branch: "main",
      repoName: "repo",
      sandboxProvider,
    })).rejects.toThrow("Could not clone the selected repository");
    expect(mocks.deleteSandbox).toHaveBeenCalledWith("sandbox-1", sandboxProvider);
  });
});

describe("withEphemeralGitAuth", () => {
  it("keeps the token out of the Git process environment and removes the helper", async () => {
    const { runtime, uploaded } = fakeSandbox();
    const token = "test-token-must-not-be-in-proc-environ";

    const env = await withEphemeralGitAuth(runtime as never, token, async (gitEnv) => gitEnv);

    expect(JSON.stringify(env)).not.toContain(token);
    expect(env).toMatchObject({ GIT_TERMINAL_PROMPT: "0" });
    expect([...uploaded.values()]).toContain(token);
    expect(runtime.fs.deleteFile).toHaveBeenCalledWith(expect.stringMatching(/^\/tmp\/autopr-git-auth-/), true);
  });

  it("reports a credential-cleanup failure", async () => {
    const { runtime } = fakeSandbox();
    runtime.fs.deleteFile.mockRejectedValue(new Error("cleanup denied"));

    await expect(withEphemeralGitAuth(runtime as never, "secret-token", async () => "done"))
      .rejects.toThrow("Could not remove temporary Git credentials");
  });
});
