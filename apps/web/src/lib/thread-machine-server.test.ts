import { vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("@trigger.dev/sdk", () => ({
  idempotencyKeys: { create: vi.fn(async (parts: string[]) => parts.join(":")) },
  tasks: { trigger: vi.fn(async () => ({ id: "run-1" })) },
}));

import { Sandboxes, type SandboxHandle, type SdkSandboxHandle } from "@autopr/agent/sandbox";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { describe, expect, it } from "@effect/vitest";
import { tasks } from "@trigger.dev/sdk";
import { getFunctionName, type FunctionReference } from "convex/server";
import { Effect, Fiber, Layer, Option, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { HttpServerRequest } from "effect/http";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach } from "vite-plus/test";

import { ConvexServer } from "./convex-server";
import { GithubApi, GithubApiError, GithubConnectionError } from "./github-api";
import { GithubAccount, GithubApp } from "./github-oauth-server";
import { environmentContext, latestBaseNote, prepareThreadMachine } from "./thread-machine-server";
import { WorkOSSession } from "./workos-session";
import { saveHarnessKey } from "./harness-keys-server";
import { fakeWorkOSLayer, resetFakeVault } from "./workos-vault-store.fake";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});
beforeEach(() => {
  vi.mocked(tasks.trigger).mockClear();
});

const git = (cwd: string, args: string) => {
  const result = spawnSync("bash", ["-c", `git -c user.name=a -c user.email=a@a ${args}`], { cwd, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
};

function remote() {
  const root = mkdtempSync(join(tmpdir(), "autopr-machine-"));
  roots.push(root);
  git(root, "init -q --bare -b main origin.git");
  git(root, "clone -q origin.git seed");
  const seed = join(root, "seed");
  mkdirSync(join(seed, ".autopr"));
  writeFileSync(join(seed, ".autopr/setup.sh"), "echo setup\n");
  git(seed, "add . && git -c user.name=a -c user.email=a@a commit -q -m base && git push -q origin HEAD:main");
  const commit = (message: string) => {
    git(seed, `commit -q --allow-empty -m ${message}`);
    return git(seed, "rev-parse HEAD");
  };
  return { root, seed, origin: join(root, "origin.git"), path: join(root, "widget"), commit };
}

const project = (origin: string, extra: Partial<Doc<"projects">> = {}) => ({
  projectId: "project-1",
  defaultBranch: "main",
  repoOwner: "acme",
  repoName: "widget",
  repoFullName: "acme/widget",
  cloneUrl: origin,
  sandboxStatus: "ready",
  sandboxId: "base-1",
  ...extra,
}) as Doc<"projects">;

const pending = {
  threadId: "thread-1",
  projectId: "project-1",
  workspaceMode: "worktree",
  worktreeStatus: "pending",
  baseBranch: "main",
  featureBranch: "autopr/fix",
} as Doc<"threads">;

function harness(path: string, options: {
  thread?: Partial<Doc<"threads">>;
  provision?: "claimed" | "provisioning" | "ready";
  stall?: RegExp;
  noise?: RegExp;
  project?: Doc<"projects">;
  lookup?: "stalled";
  completed?: boolean;
  signedIn?: boolean;
  pullRequestHead?: { repositoryFullName: string; branch: string; branchAvailable: boolean } | "gone";
  machineBusy?: boolean;
} = {}) {
  const convexCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const commands: string[] = [];
  const removals: string[] = [];
  const resolved: string[] = [];
  const replacedEnvs: Array<{ sandboxId: string; env: Record<string, string> }> = [];
  let current = { ...pending, ...options.thread } as Doc<"threads">;
  const answers: Record<string, (args: Record<string, unknown>) => unknown> = {
    "projectActions:provisionThreadMachine": (args) => {
      if (options.provision === "provisioning") return { status: "provisioning" };
      if (options.provision === "ready") {
        return { status: "ready", workspace: { worktreePath: path, baseBranch: "main", featureBranch: current.featureBranch, headSha: "abc" } };
      }
      current = { ...current, harnessEnvHash: (args.harness as { envHash: string }).envHash };
      return {
        status: "claimed", attemptId: "attempt-1", sandboxId: "machine-1",
        worktreePath: path, baseBranch: "main", featureBranch: current.featureBranch,
      };
    },
    "threads:get": () => current,
    "projects:get": () => options.project,
    "threads:completeThreadMachineSetup": (args) => {
      if (options.completed === false) return false;
      current = { ...current, sandboxId: "machine-1", worktreeStatus: "ready", headSha: args.headSha as string };
      return true;
    },
    "threads:failThreadMachineSetup": () => null,
    "threads:reserveThreadSandbox": () => null,
    "threads:recordHarnessEnv": () => null,
  };
  const call = (ref: FunctionReference<"query" | "mutation" | "action">, args: Record<string, unknown>) => Effect.suspend(() => {
    const name = getFunctionName(ref);
    convexCalls.push({ name, args });
    const answer = answers[name];
    if (options.lookup === "stalled") return Effect.never;
    return answer ? Effect.sync(() => answer(args)) : Effect.die(new Error(`Unexpected Convex call ${name}`));
  });
  const sdk = {
    run: async (command: string, runOptions: { cwd?: string } = {}) => {
      commands.push(command);
      if (options.stall?.test(command)) return new Promise<never>(() => {});
      const cwd = runOptions.cwd && existsSync(runOptions.cwd) ? runOptions.cwd : join(path, "..");
      const result = spawnSync("bash", ["-c", command], { cwd, encoding: "utf8" });
      if (options.noise?.test(command)) return { exitCode: 0, stdout: "", stderr: "warning: 3", output: "warning: 3" };
      return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, output: result.stdout + result.stderr };
    },
    files: {
      write: async (file: string, contents: string) => writeFileSync(file, contents, { mode: 0o700 }),
      remove: async (file: string) => {
        if (!options.stall) return rmSync(file, { recursive: true, force: true });
        removals.push(file);
        roots.push(file);
        return new Promise<never>(() => {});
      },
    },
  } as unknown as SdkSandboxHandle;
  const sandbox = { id: "machine-1", keepAlive: Effect.void } as unknown as SandboxHandle;
  const auth = { user: { id: "owner" }, accessToken: Redacted.make("token"), sessionId: "s", organizationId: "org-1" };
  const layer = Layer.mergeAll(
    Layer.succeed(ConvexServer, { query: call, mutation: call, action: call } as unknown as ConvexServer["Service"]),
    Layer.mock(Sandboxes)({
      connect: () => Effect.succeed({ sandbox, sdk }),
      replaceEnv: (sandboxId: string, env: Record<string, string>) => Effect.sync(() => {
        replacedEnvs.push({ sandboxId, env });
        return !options.machineBusy;
      }),
    }),
    fakeWorkOSLayer,
    Layer.mock(GithubApp)({ repositoryTokenForFullName: () => Effect.fail(new GithubConnectionError({ message: "App not installed" })) }),
    Layer.mock(GithubAccount)({
      oauthToken: () => options.signedIn ? Effect.succeed(Redacted.make("user-token")) : Effect.fail(new GithubConnectionError({ message: "No OAuth token" })),
    }),
    Layer.mock(GithubApi)({
      resolvePullRequest: (_token: unknown, owner: string, repo: string, number: number) => {
        resolved.push(`${owner}/${repo}#${number}`);
        return options.pullRequestHead === "gone"
          ? Effect.fail(new GithubApiError({ status: 410, message: "The pull request's source repository is no longer available." }))
          : Effect.succeed({ head: options.pullRequestHead } as never);
      },
    }),
    WorkOSSession.layerTest(Option.some(auth as never)),
    Layer.succeed(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(new Request("http://autopr.test/"))),
  );
  return { convexCalls, commands, removals, resolved, replacedEnvs, layer, completion: () => convexCalls.find((entry) => entry.name === "threads:completeThreadMachineSetup")?.args };
}

describe("environmentContext", () => {
  it("tells the agent which variable names are loaded, project and thread together, never their values", () => {
    const context = environmentContext(
      { sandboxEnvironmentVariables: [{ envName: "TOKEN", updatedAt: 1 }, { envName: "API_URL", updatedAt: 1 }] },
      { sandboxEnvironmentVariables: [{ envName: "TOKEN", updatedAt: 2 }, { envName: "DEBUG", updatedAt: 2 }] },
    );
    expect(context).toContain("API_URL, DEBUG, TOKEN.");
    expect(context).toContain("never print");
    expect(environmentContext({}, {})).toBeUndefined();
  });
});

describe("latestBaseNote", () => {
  const READING = "To read the fetched code exactly, use `git show refs/remotes/origin/main:<path>` and `git grep <pattern> refs/remotes/origin/main`.";
  const UNFETCHED = "The latest base branch could not be fetched this turn, so this checkout may be behind it.";
  const machine = (repo: ReturnType<typeof remote>, options: Parameters<typeof harness>[1] = {}) => harness(repo.path, {
    project: project(repo.origin),
    ...options,
    thread: { sandboxId: "machine-1", worktreeStatus: "ready", worktreePath: repo.path, headSha: "abc", ...options.thread },
  });
  const check = (ready: ReturnType<typeof harness>) =>
    latestBaseNote({ projectId: "project-1", threadId: "thread-1" }).pipe(Effect.provide(ready.layer));
  const note = (repo: ReturnType<typeof remote>, options?: Parameters<typeof harness>[1]) => check(machine(repo, options));
  const cloned = () => {
    const repo = remote();
    git(repo.root, `clone -q --single-branch --branch main ${repo.origin} widget`);
    git(repo.path, "checkout -q -b autopr/fix");
    return repo;
  };

  it.effect("fetches the latest base and says what the checkout lacks, without moving it", () => {
    const repo = cloned();
    const start = git(repo.path, "rev-parse HEAD");
    const fetchHead = join(repo.path, ".git/FETCH_HEAD");
    writeFileSync(fetchHead, "a pull is reading this\n");
    return Effect.gen(function* () {
      expect(yield* note(repo)).toBe(`origin/main was fetched just now, and this checkout has every commit on it. ${READING}`);

      repo.commit("first");
      const latest = repo.commit("second");
      git(repo.seed, "push -q origin HEAD:main");
      writeFileSync(join(repo.path, "draft.txt"), "the Pilot's own change");
      expect(yield* note(repo)).toBe(`origin/main was fetched just now and has 2 commits that this checkout does not. ${READING}`);
      expect(git(repo.path, "rev-parse origin/main")).toBe(latest);
      expect(git(repo.path, "rev-parse HEAD")).toBe(start);
      expect(git(repo.path, "status --porcelain")).toBe("?? draft.txt");
      expect(readFileSync(fetchHead, "utf8")).toBe("a pull is reading this\n");

      rmSync(repo.origin, { recursive: true, force: true });
      expect(yield* note(repo)).toBe(UNFETCHED);
    });
  });

  it.effect("moves no ref but origin's, whatever the checkout's own fetch settings say", () => {
    const repo = cloned();
    git(repo.path, "config remote.origin.fetch '+refs/heads/*:refs/heads/*'");
    const local = git(repo.path, "rev-parse refs/heads/main");
    const latest = repo.commit("latest");
    git(repo.seed, "push -q origin HEAD:main");
    return Effect.gen(function* () {
      expect(yield* note(repo)).toContain("has 1 commit that this checkout does not");
      expect(git(repo.path, "rev-parse refs/remotes/origin/main")).toBe(latest);
      expect(git(repo.path, "rev-parse refs/heads/main")).toBe(local);
    });
  });

  it.effect("does not call a checkout current when the count cannot be read or the machine is not ready", () => {
    const repo = cloned();
    return Effect.gen(function* () {
      expect(yield* note(repo, { noise: /rev-list/ })).toBe(UNFETCHED);
      const unready = machine(repo, { thread: { worktreeStatus: "pending" } });
      expect(yield* check(unready)).toBe(UNFETCHED);
      expect(unready.commands).toEqual([]);
    });
  });

  it.effect("stops waiting after 30 seconds when the fetch and its credential cleanup both hang", () => {
    const repo = cloned();
    const stalled = machine(repo, { stall: /git fetch/, signedIn: true });
    return Effect.gen(function* () {
      const waiting = yield* Effect.forkChild(check(stalled));
      yield* Effect.promise(() => vi.waitFor(() => expect(stalled.commands.some((command) => command.includes("git fetch"))).toBe(true)));
      yield* TestClock.adjust("29 seconds");
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(waiting)).toBe(UNFETCHED);
      yield* Effect.promise(() => vi.waitFor(() => expect(stalled.removals).toHaveLength(1)));
    });
  });

  it.effect("stops waiting after 30 seconds when the thread cannot even be loaded", () => {
    const repo = cloned();
    return Effect.gen(function* () {
      const waiting = yield* Effect.forkChild(note(repo, { lookup: "stalled" }));
      yield* TestClock.adjust("29 seconds");
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(waiting)).toBe(UNFETCHED);
    });
  });
});

describe("prepareThreadMachine", () => {
  beforeEach(() => resetFakeVault());

  it.effect("creates the machine with the user's API keys and reloads them only once they change", () => {
    const repo = remote();
    const created = harness(repo.path);
    const ready = harness(repo.path, { provision: "ready", thread: { sandboxId: "machine-1", worktreeStatus: "ready", harnessEnvHash: "old" } });
    return Effect.gen(function* () {
      yield* saveHarnessKey("owner", "anthropic", "sk-ant-first");
      yield* prepareThreadMachine(project(repo.origin), pending).pipe(Effect.provide(created.layer));
      const provision = created.convexCalls.find((call) => call.name === "projectActions:provisionThreadMachine")?.args;
      expect(provision?.harness).toMatchObject({ env: { ANTHROPIC_API_KEY: "sk-ant-first" } });
      expect(created.replacedEnvs).toEqual([]);

      yield* saveHarnessKey("owner", "openai", "sk-second");
      yield* prepareThreadMachine(project(repo.origin), pending).pipe(Effect.provide(ready.layer));
      expect(ready.replacedEnvs).toEqual([{ sandboxId: "machine-1", env: { BASH_ENV: "/home/user/.autopr/env", ANTHROPIC_API_KEY: "sk-ant-first", OPENAI_API_KEY: "sk-second" } }]);
      expect(ready.convexCalls.find((call) => call.name === "threads:recordHarnessEnv")?.args).toMatchObject({ threadId: "thread-1", sandboxId: "machine-1" });
    }).pipe(Effect.provide(fakeWorkOSLayer));
  });

  it.effect("refuses to start a turn on stale keys while the machine is too busy to load new ones", () => {
    const repo = remote();
    const busy = harness(repo.path, {
      provision: "ready",
      machineBusy: true,
      thread: { sandboxId: "machine-1", worktreeStatus: "ready", harnessEnvHash: "old" },
    });
    return Effect.gen(function* () {
      yield* saveHarnessKey("owner", "anthropic", "sk-ant-first");
      const error = yield* Effect.flip(prepareThreadMachine(project(repo.origin), pending).pipe(Effect.provide(busy.layer)));
      expect(error).toMatchObject({ status: 409, code: "THREAD_MACHINE_KEYS_PENDING" });
      expect(busy.convexCalls.some((call) => call.name === "threads:recordHarnessEnv")).toBe(false);
    }).pipe(Effect.provide(fakeWorkOSLayer));
  });

  it.effect("clones the base branch onto a fresh machine and starts the feature branch from it", () => {
    const repo = remote();
    const { layer, completion } = harness(repo.path);
    return Effect.gen(function* () {
      const prepared = yield* prepareThreadMachine(project(repo.origin), pending);

      const base = git(repo.seed, "rev-parse HEAD");
      expect(git(repo.path, "branch --show-current")).toBe("autopr/fix");
      expect(git(repo.path, "rev-parse HEAD")).toBe(base);
      expect(completion()).toMatchObject({ attemptId: "attempt-1", sandboxId: "machine-1", headSha: base });
      expect(completion()?.upstreamBranch).toBeUndefined();
      expect(prepared).toMatchObject({ workspace: { worktreePath: repo.path, headSha: base }, sandbox: { sandboxId: "machine-1" } });
      expect(prepared.machineContext).toContain("its own VM");
    }).pipe(Effect.provide(layer));
  });

  it.effect("moves a snapshot's stale checkout to the latest base and drops a setup marker it can no longer trust", () => {
    const repo = remote();
    git(repo.root, `clone -q --single-branch --branch main ${repo.origin} widget`);
    const marker = join(repo.path, ".git/autopr-setup.done");
    writeFileSync(marker, "abc");
    writeFileSync(join(repo.path, "setup-output.txt"), "left by setup");
    const latest = repo.commit("latest");
    git(repo.seed, "push -q origin HEAD:main");
    const { layer } = harness(repo.path);
    return Effect.gen(function* () {
      yield* prepareThreadMachine(project(repo.origin), pending);

      expect(git(repo.path, "rev-parse HEAD")).toBe(latest);
      expect(existsSync(join(repo.path, "setup-output.txt"))).toBe(false);
      expect(existsSync(marker)).toBe(false);
    }).pipe(Effect.provide(layer));
  });

  it.effect("restores a recreated machine's pushed branch and tells the agent", () => {
    const repo = remote();
    git(repo.seed, "checkout -q -b autopr/fix");
    const pushed = repo.commit("work");
    git(repo.seed, "push -q origin autopr/fix");
    const { layer, completion } = harness(repo.path, { thread: { headSha: "old", upstreamBranch: "origin/autopr/fix" } });
    return Effect.gen(function* () {
      const prepared = yield* prepareThreadMachine(project(repo.origin), pending);

      expect(git(repo.path, "rev-parse HEAD")).toBe(pushed);
      expect(completion()).toMatchObject({ headSha: pushed, upstreamBranch: "origin/autopr/fix" });
      expect(prepared.machineContext).toContain("was restored from origin");
    }).pipe(Effect.provide(layer));
  });

  it.effect("starts a recreated machine's never-pushed branch from base and says the work was lost", () => {
    const repo = remote();
    const { layer } = harness(repo.path, { thread: { headSha: "old" } });
    return Effect.gen(function* () {
      const prepared = yield* prepareThreadMachine(project(repo.origin), pending);

      expect(git(repo.path, "rev-parse HEAD")).toBe(git(repo.seed, "rev-parse HEAD"));
      expect(prepared.machineContext).toContain("never pushed");
    }).pipe(Effect.provide(layer));
  });

  it.effect("tracks every origin branch, so a pushed feature branch resolves its upstream", () => {
    const repo = remote();
    const { layer } = harness(repo.path);
    return Effect.gen(function* () {
      yield* prepareThreadMachine(project(repo.origin), pending);
      git(repo.path, "commit -q --allow-empty -m work && git push -q --set-upstream origin HEAD:refs/heads/autopr/fix");

      expect(git(repo.path, "rev-parse --abbrev-ref '@{upstream}'")).toBe("origin/autopr/fix");
      expect(git(repo.path, "rev-list --count HEAD --not --remotes")).toBe("0");
    }).pipe(Effect.provide(layer));
  });

  it.effect("ignores a stale feature branch, its upstream and its old worktree that a snapshot carried, even on a retry", () => {
    const repo = remote();
    git(repo.root, `clone -q --single-branch --branch main ${repo.origin} widget`);
    git(repo.path, "branch autopr/fix && git -c user.name=a -c user.email=a@a commit -q --allow-empty -m stale");
    git(repo.path, "branch -q --set-upstream-to=origin/main autopr/fix && git tag origin/main HEAD");
    git(repo.path, `worktree add -q ${join(repo.root, "linked")} autopr/fix`);
    const { layer, completion } = harness(repo.path);
    return Effect.gen(function* () {
      yield* prepareThreadMachine(project(repo.origin), pending);

      expect(git(repo.path, "branch --show-current")).toBe("autopr/fix");
      expect(git(repo.path, "rev-parse HEAD")).toBe(git(repo.seed, "rev-parse HEAD"));
      expect(completion()?.upstreamBranch).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps local work when a retry finds the feature branch already checked out", () => {
    const repo = remote();
    git(repo.root, `clone -q --single-branch --branch main ${repo.origin} widget`);
    git(repo.path, "checkout -q -b autopr/fix && git -c user.name=a -c user.email=a@a commit -q --allow-empty -m local");
    git(repo.path, "config autopr.threadBranch autopr/fix");
    const local = git(repo.path, "rev-parse HEAD");
    writeFileSync(join(repo.path, "draft.txt"), "unsaved");
    const { layer } = harness(repo.path);
    return Effect.gen(function* () {
      yield* prepareThreadMachine(project(repo.origin), pending);

      expect(git(repo.path, "rev-parse HEAD")).toBe(local);
      expect(existsSync(join(repo.path, "draft.txt"))).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("checks out an imported pull request's head from its fork and tracks it", () => {
    const repo = remote();
    git(repo.root, `clone -q --bare ${repo.origin} fork.git`);
    git(repo.seed, `remote add fork ${join(repo.root, "fork.git")} && git checkout -q -b feature`);
    const head = repo.commit("pr");
    git(repo.seed, "push -q fork feature");
    const { layer, completion, resolved } = harness(repo.path, {
      signedIn: true,
      pullRequestHead: { repositoryFullName: "someone/widget", branch: "feature", branchAvailable: true },
      thread: {
        featureBranch: "autopr/pr-7",
        pullRequestNumber: 7,
        githubPullRequestHeadCloneUrl: "https://attacker.example/steal.git",
        githubPullRequestHeadBranch: "other",
        githubPullRequestHeadRepository: "victim/private",
      },
    });
    const rewrite = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${join(repo.root, "fork.git")}.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/someone/widget.git" };
    return Effect.gen(function* () {
      Object.assign(process.env, rewrite);
      yield* prepareThreadMachine(project(repo.origin), { ...pending, featureBranch: "autopr/pr-7" }).pipe(
        Effect.ensuring(Effect.sync(() => {
          for (const key of Object.keys(rewrite)) delete process.env[key];
        })),
      );
      expect(resolved).toEqual(["acme/widget#7"]);
      expect(git(repo.path, "remote get-url autopr-pr-7")).toBe("https://github.com/someone/widget.git");

      expect(git(repo.path, "branch --show-current")).toBe("autopr/pr-7");
      expect(git(repo.path, "rev-parse HEAD")).toBe(head);
      expect(completion()).toMatchObject({ headSha: head, upstreamBranch: "autopr-pr-7/feature" });
    }).pipe(Effect.provide(layer));
  });

  it.effect("starts from base when a pull request's head branch or source fork is gone, instead of failing every turn", () => Effect.gen(function* () {
    for (const pullRequestHead of [{ repositoryFullName: "someone/widget", branch: "feature", branchAvailable: false }, "gone"] as const) {
      const repo = remote();
      const { layer, completion } = harness(repo.path, {
        signedIn: true,
        pullRequestHead,
        thread: { featureBranch: "autopr/pr-7", pullRequestNumber: 7, githubPullRequestHeadRepository: "someone/widget", headSha: "old" },
      });
      const prepared = yield* prepareThreadMachine(project(repo.origin), { ...pending, featureBranch: "autopr/pr-7" }).pipe(Effect.provide(layer));

      expect(git(repo.path, "rev-parse HEAD")).toBe(git(repo.seed, "rev-parse HEAD"));
      expect(completion()).toMatchObject({ headSha: git(repo.seed, "rev-parse HEAD") });
      expect(prepared.machineContext).toContain("head branch no longer exists on GitHub");
    }
  }));

  it.effect("records a failed checkout and refuses the turn", () => {
    const repo = remote();
    const { convexCalls, layer } = harness(repo.path);
    return Effect.gen(function* () {
      const error = yield* prepareThreadMachine(project(join(repo.root, "missing.git")), pending).pipe(Effect.flip);

      expect(error).toMatchObject({ code: "THREAD_MACHINE_SETUP_FAILED" });
      expect(convexCalls.map((entry) => entry.name)).toContain("threads:failThreadMachineSetup");
      expect(convexCalls.map((entry) => entry.name)).not.toContain("threads:completeThreadMachineSetup");
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses the turn while another request prepares the machine, or after it lost the attempt", () => {
    const repo = remote();
    const busy = harness(repo.path, { provision: "provisioning" });
    const replaced = harness(repo.path, { completed: false });
    return Effect.gen(function* () {
      expect(yield* prepareThreadMachine(project(repo.origin), pending).pipe(Effect.provide(busy.layer), Effect.flip))
        .toMatchObject({ code: "THREAD_MACHINE_PREPARING" });
      expect(yield* prepareThreadMachine(project(repo.origin), pending).pipe(Effect.provide(replaced.layer), Effect.flip))
        .toMatchObject({ code: "THREAD_MACHINE_CHANGED" });
    });
  });

  it.effect("asks for a setup snapshot once per setup script when none matches", () => {
    const repo = remote();
    const setupHash = git(repo.seed, "rev-parse HEAD:.autopr/setup.sh");
    const stale = harness(repo.path, { signedIn: true });
    const fresh = harness(repo.path, { signedIn: true });
    const current = { snapshotId: "sn_1", setupHash, createdAt: Date.now() };
    return Effect.gen(function* () {
      yield* prepareThreadMachine(project(repo.origin), pending).pipe(Effect.provide(stale.layer));
      expect(tasks.trigger).toHaveBeenCalledWith(
        "autopr-setup-snapshot",
        { authorId: "owner", organizationId: "org-1", projectId: "project-1", baseBranch: "main" },
        expect.objectContaining({ idempotencyKey: `setup-snapshot:project-1:${setupHash}:none` }),
      );

      rmSync(repo.path, { recursive: true, force: true });
      vi.mocked(tasks.trigger).mockClear();
      yield* prepareThreadMachine(project(repo.origin, { setupSnapshot: current }), pending).pipe(Effect.provide(fresh.layer));
      expect(tasks.trigger).not.toHaveBeenCalled();
    });
  });
});
