import { vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("@trigger.dev/sdk", () => ({
  idempotencyKeys: { create: vi.fn(async (parts: string[]) => parts.join(":")) },
  tasks: { trigger: vi.fn(async () => ({ id: "run-1" })) },
}));

import { turnSnapshotCommand } from "@autopr/agent";
import { SandboxError, SandboxNotFound, Sandboxes, type SandboxHandle, type SdkSandboxHandle } from "@autopr/agent/sandbox";
import { memorySession } from "@autopr/agent/testing";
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

import { ConvexCallError, ConvexServer } from "./convex-server";
import { GithubApi, GithubApiError, GithubConnectionError } from "./github-api";
import { GithubAccount } from "./github-oauth-server";
import { latestBaseNote, prepareThreadMachine } from "./thread-machine-server";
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
  renamedDuringCheckout?: string;
  signedIn?: boolean;
  deleted?: string;
  installedRevision?: number;
  reserve?: () => unknown;
  onConnect?: () => Partial<Doc<"threads">>;
  pullRequestHead?: { repositoryFullName: string; branch: string; branchAvailable: boolean } | "gone";
} = {}) {
  const convexCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const commands: string[] = [];
  const removals: string[] = [];
  const resolved: string[] = [];
  const connected: Array<string | undefined> = [];
  let current = { ...pending, ...options.thread } as Doc<"threads">;
  const answers: Record<string, (args: Record<string, unknown>) => unknown> = {
    "projectActions:provisionThreadMachine": () => {
      if (options.provision === "provisioning") return { status: "provisioning" };
      if (options.provision === "ready") {
        return { status: "ready", workspace: { worktreePath: path, baseBranch: "main", featureBranch: current.featureBranch, headSha: "abc" } };
      }
      return {
        status: "claimed", attemptId: "attempt-1", sandboxId: "machine-1",
        worktreePath: path, baseBranch: "main", featureBranch: current.featureBranch,
      };
    },
    "threads:get": () => current,
    "projects:get": () => options.project,
    "threads:completeThreadMachineSetup": (args) => {
      if (options.completed === false) return { status: "replaced" };
      if (options.renamedDuringCheckout && args.featureBranch !== options.renamedDuringCheckout) {
        current = { ...current, featureBranch: options.renamedDuringCheckout };
        return { status: "renamed", featureBranch: options.renamedDuringCheckout };
      }
      current = { ...current, sandboxId: "machine-1", worktreeStatus: "ready", headSha: args.headSha as string };
      return { status: "ready" };
    },
    "threads:failThreadMachineSetup": () => null,
    "threads:reserveThreadSandbox": options.reserve ?? (() => null),
  };
  const call = (ref: FunctionReference<"query" | "mutation" | "action">, args: Record<string, unknown>) => Effect.suspend(() => {
    const name = getFunctionName(ref);
    convexCalls.push({ name, args });
    const answer = answers[name];
    if (options.lookup === "stalled") return Effect.never;
    return answer
      ? Effect.try({ try: () => answer(args), catch: (cause) => ConvexCallError.fromCause(cause) })
      : Effect.die(new Error(`Unexpected Convex call ${name}`));
  });
  const sdk = {
    run: async (command: string, runOptions: { cwd?: string; stdin?: string } = {}) => {
      commands.push(command);
      if (options.stall?.test(command)) return new Promise<never>(() => {});
      const cwd = runOptions.cwd && existsSync(runOptions.cwd) ? runOptions.cwd : join(path, "..");
      const result = spawnSync("bash", ["-c", command], {
        cwd,
        encoding: "utf8",
        input: runOptions.stdin ?? "",
        env: { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `url.${join(path, "..")}/.insteadOf`, GIT_CONFIG_VALUE_0: "https://github.com/" },
      });
      if (options.noise?.test(command)) return { exitCode: 0, stdout: "", stderr: "warning: 3", output: "warning: 3" };
      return { exitCode: result.status, stdout: result.stdout, stderr: result.stderr, output: result.stdout + result.stderr };
    },
    files: {
      read: async (file: string) => options.installedRevision === undefined
        ? (await memorySession()).sdk.files.read(file)
        : `AUTOPR_ENV_REVISION=${options.installedRevision}\nAUTOPR_ENV_NAMES='API_KEY'\n`,
      write: async (file: string, contents: string) => writeFileSync(file, contents, { mode: 0o700 }),
      remove: async (file: string) => {
        if (!options.stall) return rmSync(file, { recursive: true, force: true });
        removals.push(file);
        roots.push(file);
        return new Promise<never>(() => {});
      },
    },
  } as unknown as SdkSandboxHandle;
  const sandbox = { id: "machine-1", keepAlive: Effect.void, attach: Effect.succeed(sdk) } as unknown as SandboxHandle;
  const auth = { user: { id: "owner" }, accessToken: Redacted.make("token"), sessionId: "s", organizationId: "org-1" };
  const layer = Layer.mergeAll(
    Layer.succeed(ConvexServer, { query: call, mutation: call, action: call } as unknown as ConvexServer["Service"]),
    Layer.mock(Sandboxes)({
      connect: ({ sandboxId }) => Effect.suspend(() => {
        if (sandboxId === options.deleted) {
          return Effect.fail(new SandboxError({ sandboxId, reason: new SandboxNotFound({ message: "No such machine." }) }));
        }
        connected.push(sandboxId);
        current = { ...current, ...options.onConnect?.() };
        return Effect.succeed({ sandbox, sdk });
      }),
    }),
    fakeWorkOSLayer,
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
  const called = (name: string) => convexCalls.filter((entry) => entry.name === name).length;
  return { convexCalls, called, connected, commands, removals, resolved, layer, completion: () => convexCalls.find((entry) => entry.name === "threads:completeThreadMachineSetup")?.args };
}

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
});

describe("prepareThreadMachine", () => {
  beforeEach(() => resetFakeVault());

  it.effect("creates the machine without the user's API keys, which stay in the vault", () => {
    const repo = remote();
    const created = harness(repo.path);
    return Effect.gen(function* () {
      yield* saveHarnessKey("owner", "anthropic", "sk-ant-first");
      yield* prepareThreadMachine(project(repo.origin), pending).pipe(Effect.provide(created.layer));
      const provision = created.convexCalls.find((call) => call.name === "projectActions:provisionThreadMachine")?.args;
      expect(provision).toEqual({ projectId: "project-1", threadId: "thread-1" });
      expect(JSON.stringify(created.convexCalls)).not.toContain("sk-ant-first");
      expect(created.commands.join("\n")).not.toContain("sk-ant-first");
    }).pipe(Effect.provide(fakeWorkOSLayer));
  });

  it.effect("prepares the checkout, token and setup hash in one command that leaves no credentials behind", () => {
    const repo = remote();
    git(repo.root, `clone -q --single-branch --branch main ${repo.origin} widget`);
    const hook = join(repo.path, ".git/hooks/post-checkout");
    writeFileSync(hook, "#!/bin/sh\necho \"askpass=${GIT_ASKPASS-none}\" > \"$(git rev-parse --git-dir)/seen\"\n", { mode: 0o755 });
    const ready = harness(repo.path, { signedIn: true });
    return Effect.gen(function* () {
      yield* prepareThreadMachine(project(repo.origin), pending);

      expect(ready.commands).toHaveLength(1);
      expect(ready.commands[0]).not.toContain("user-token");
      const directory = /\/tmp\/autopr-git-auth-[0-9a-f-]+/.exec(ready.commands[0]!)?.[0];
      expect(existsSync(directory!)).toBe(false);
      expect(readFileSync(join(repo.path, ".git/seen"), "utf8")).toContain("askpass=none");
      expect(vi.mocked(tasks.trigger).mock.calls[0]?.[2]?.idempotencyKey).toContain(git(repo.seed, "rev-parse HEAD:.autopr/setup.sh"));
    }).pipe(Effect.provide(ready.layer));
  });

  it.effect("asks the user to connect GitHub when a repository cannot be read without their token", () => {
    const repo = remote();
    rmSync(repo.origin, { recursive: true });
    const signedOut = harness(repo.path);
    return Effect.gen(function* () {
      const failure = yield* Effect.flip(prepareThreadMachine(project(repo.origin), pending));
      expect(failure).toMatchObject({ status: 401, code: "GITHUB_NOT_CONNECTED", message: "No OAuth token" });
    }).pipe(Effect.provide(signedOut.layer));
  });

  it.effect("renames the branch when its generated name arrives during the checkout", () => {
    const repo = remote();
    const ready = harness(repo.path, { renamedDuringCheckout: "autopr/faster-startup" });
    return Effect.gen(function* () {
      const prepared = yield* prepareThreadMachine(project(repo.origin), pending);
      expect(prepared.workspace.featureBranch).toBe("autopr/faster-startup");
      expect(git(repo.path, "branch --show-current")).toBe("autopr/faster-startup");
      expect(git(repo.path, "config autopr.threadBranch")).toBe("autopr/faster-startup");
    }).pipe(Effect.provide(ready.layer));
  });

  it.effect("starts an imported pull request from its head, or from base when the head is gone", () => {
    const repo = remote();
    mkdirSync(join(repo.root, "someone"));
    git(repo.root, "clone -q --bare origin.git someone/widget.git");
    git(repo.seed, "checkout -q -b patch-1");
    const head = repo.commit("patch");
    git(repo.seed, `push -q ${join(repo.root, "someone/widget.git")} patch-1`);
    const thread = { pullRequest: { number: 7, url: "u", branch: "patch-1", imported: {} } } as unknown as Partial<Doc<"threads">>;
    const open = harness(repo.path, { signedIn: true, thread, pullRequestHead: { repositoryFullName: "someone/widget", branch: "patch-1", branchAvailable: true } });
    const gonePath = join(repo.root, "gone");
    const gone = harness(gonePath, { signedIn: true, thread, pullRequestHead: "gone" });
    return Effect.gen(function* () {
      yield* prepareThreadMachine(project(repo.origin), pending).pipe(Effect.provide(open.layer));
      expect(open.completion()).toMatchObject({ headSha: head, upstreamBranch: "autopr-pr-7/patch-1" });
      expect(open.commands).toHaveLength(2);

      const prepared = yield* prepareThreadMachine(project(repo.origin), pending).pipe(Effect.provide(gone.layer));
      expect(git(gonePath, "rev-parse HEAD")).toBe(git(repo.origin, "rev-parse main"));
      expect(prepared.machineContext).toContain("head branch no longer exists");
    });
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

  it.effect("checks out an existing branch from origin on the thread's first machine without warning about lost work", () => {
    const repo = remote();
    git(repo.seed, "checkout -q -b autopr/fix");
    const pushed = repo.commit("work");
    git(repo.seed, "push -q origin autopr/fix");
    const { layer, completion } = harness(repo.path, { thread: { upstreamBranch: "origin/autopr/fix" } });
    return Effect.gen(function* () {
      const prepared = yield* prepareThreadMachine(project(repo.origin), pending);

      expect(git(repo.path, "rev-parse HEAD")).toBe(pushed);
      expect(completion()).toMatchObject({ headSha: pushed, upstreamBranch: "origin/autopr/fix" });
      expect(prepared.machineContext ?? "").not.toContain("restored");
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

  it.effect("does not call a merged branch unpushed once GitHub has deleted it", () => {
    const repo = remote();
    const { layer } = harness(repo.path, { thread: { headSha: "old", pullRequest: { number: 7, url: "u", branch: "autopr/fix" } } });
    return Effect.gen(function* () {
      const prepared = yield* prepareThreadMachine(project(repo.origin), pending);

      expect(git(repo.path, "rev-parse HEAD")).toBe(git(repo.seed, "rev-parse HEAD"));
      expect(prepared.machineContext).toContain("no longer exists on origin");
      expect(prepared.machineContext).not.toContain("never pushed");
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
});

describe("a message to a thread whose machine is set up", () => {
  const ready = {
    sandboxId: "machine-1", worktreeStatus: "ready", worktreePath: "/home/user/widget", headSha: "abc", sandboxEnvironmentRevision: 30,
  } satisfies Partial<Doc<"threads">>;
  const saved = project("origin", { sandboxEnvironmentVariables: [{ envName: "API_KEY", updatedAt: 1 }], sandboxEnvironmentRevision: 500 });
  const machine = (options: Parameters<typeof harness>[1] = {}, path = ready.worktreePath) =>
    harness(path, { provision: "ready", project: saved, installedRevision: 530, ...options, thread: { ...ready, ...options.thread } });
  const prepare = (created: ReturnType<typeof harness>, thread: Partial<Doc<"threads">> = {}, of = saved) =>
    prepareThreadMachine(of, { ...pending, ...ready, ...thread }).pipe(Effect.provide(created.layer));
  const PROVISION = "projectActions:provisionThreadMachine";

  it.effect("wakes the machine and starts without the provisioning action", () => {
    const created = machine();
    return Effect.gen(function* () {
      const prepared = yield* prepare(created);
      expect(prepared.workspace).toEqual({
        baseBranch: "main", featureBranch: "autopr/fix", worktreePath: "/home/user/widget", headSha: "abc", upstreamBranch: undefined,
      });
      expect(prepared.sandbox).toEqual({ sandboxId: "machine-1" });
      expect(created.connected).toEqual(["machine-1"]);
      expect(created.called(PROVISION)).toBe(0);
      expect(created.called("threads:reserveThreadSandbox")).toBe(2);
    });
  });

  it.effect("skips the action for a thread that never had variables", () => {
    const plain = project("origin");
    const created = machine({ project: plain, installedRevision: undefined, thread: { sandboxEnvironmentRevision: undefined } });
    return Effect.gen(function* () {
      yield* prepare(created, { sandboxEnvironmentRevision: undefined }, plain);
      expect(created.called(PROVISION)).toBe(0);
    });
  });

  it.effect.each<[string, Parameters<typeof harness>[1]]>([
    ["the project's variables changed", { project: { ...saved, sandboxEnvironmentRevision: 501 } }],
    ["the thread's variables changed while the machine woke", { onConnect: () => ({ sandboxEnvironmentRevision: 31 }) }],
    ["the machine has no variables installed", { installedRevision: undefined }],
    ["the project's variables were saved before revisions existed", {
      project: { ...saved, sandboxEnvironmentRevision: undefined }, thread: { sandboxEnvironmentRevision: undefined }, installedRevision: undefined,
    }],
    ["the machine was replaced while it woke", { onConnect: () => ({ sandboxId: "machine-2" }) }],
    ["the machine is being deleted", { reserve: vi.fn(() => null).mockImplementationOnce(() => { throw new Error("THREAD_MACHINE_DELETING"); }) }],
  ])("asks the provisioning action when %s", ([, options]) => {
    const created = machine(options);
    return Effect.gen(function* () {
      yield* prepare(created);
      expect(created.called(PROVISION)).toBe(1);
    });
  });

  it.effect("replaces a machine that was deleted on Boat instead of failing the turn", () => {
    const repo = remote();
    const created = machine({ provision: "claimed", deleted: "machine-0", thread: { sandboxId: "machine-0" } }, repo.path);
    return Effect.gen(function* () {
      const prepared = yield* prepare(created, { sandboxId: "machine-0" }, project(repo.origin));
      expect(created.connected).toEqual(["machine-1"]);
      expect(created.called(PROVISION)).toBe(1);
      expect(prepared.sandbox).toEqual({ sandboxId: "machine-1" });
      expect(prepared.machineContext).toContain("previous machine was deleted, so a new one was created");
    });
  });

  it.effect.each<Doc<"threads">["worktreeStatus"]>(["pending", "provisioning", "failed", "cleaned"])("leaves a %s machine to the provisioning action", (worktreeStatus) => {
    const created = machine({ provision: "provisioning", thread: { worktreeStatus } });
    return Effect.gen(function* () {
      const error = yield* Effect.flip(prepare(created, { worktreeStatus }));
      expect(error).toMatchObject({ code: "THREAD_MACHINE_PREPARING" });
      expect(created.connected).toEqual([]);
      expect(created.convexCalls.map((call) => call.name)).toEqual([PROVISION]);
    });
  });

  it.effect("never opens the machine of a thread Convex refuses", () => {
    const refuse = () => { throw new Error("UNAUTHORIZED"); };
    const created = machine({ reserve: refuse });
    return Effect.gen(function* () {
      const error = yield* Effect.flip(prepare(created));
      expect(error).toMatchObject({ code: "THREAD_MACHINE_UNAVAILABLE" });
      expect(created.connected).toEqual([]);
      expect(created.called(PROVISION)).toBe(1);
    });
  });
});

describe("a forked thread's first checkout", () => {
  beforeEach(() => resetFakeVault());

  const forked = { forkedFrom: { threadId: "source", messageId: "a1", repliedAt: 1_000, branch: "autopr/source" } };
  const read = (repo: ReturnType<typeof remote>, file: string) => readFileSync(join(repo.path, file), "utf8");
  const snapshotTurn = (repo: ReturnType<typeof remote>, startedAt: number, threadId = "source") => {
    const result = spawnSync("bash", ["-c", turnSnapshotCommand({ threadId, label: "turn" }, startedAt)], { cwd: repo.path, encoding: "utf8" });
    if (result.status !== 0) throw new Error(result.stderr);
  };
  const copiedMachine = () => {
    const repo = remote();
    git(repo.root, `clone -q --single-branch --branch main ${repo.origin} widget`);
    git(repo.path, "checkout -q -b autopr/source && git config autopr.threadBranch autopr/source");
    git(repo.path, "branch -q --set-upstream-to=origin/main");
    writeFileSync(join(repo.path, "app.txt"), "first turn");
    git(repo.path, "add . && git -c user.name=a -c user.email=a@a commit -q -m work");
    return repo;
  };
  const prepare = (repo: ReturnType<typeof remote>) => {
    const ready = harness(repo.path, { thread: forked });
    return Effect.map(prepareThreadMachine(project(repo.origin), pending).pipe(Effect.provide(ready.layer)), (prepared) => ({ ...ready, prepared }));
  };

  it.effect("keeps the copied commits and uncommitted changes on the fork's own branch", () => {
    const repo = copiedMachine();
    const head = git(repo.path, "rev-parse HEAD");
    writeFileSync(join(repo.path, "app.txt"), "edited");
    writeFileSync(join(repo.path, "draft.txt"), "draft");
    snapshotTurn(repo, 500);
    return Effect.gen(function* () {
      const { prepared, completion } = yield* prepare(repo);
      expect(git(repo.path, "branch --show-current")).toBe("autopr/fix");
      expect(git(repo.path, "rev-parse autopr/source")).toBe(head);
      expect(completion()).toMatchObject({ featureBranch: "autopr/fix", headSha: head });
      expect(completion()?.upstreamBranch).toBeUndefined();
      expect([read(repo, "app.txt"), read(repo, "draft.txt")]).toEqual(["edited", "draft"]);
      expect(prepared.machineContext).toContain("Its uncommitted changes are here too");
    });
  });

  it.effect("rewinds the files and commits to the moment the forked reply finished", () => {
    const repo = copiedMachine();
    const head = git(repo.path, "rev-parse HEAD");
    writeFileSync(join(repo.path, "app.txt"), "before the fork point");
    snapshotTurn(repo, 900);
    writeFileSync(join(repo.path, "app.txt"), "at the fork point");
    writeFileSync(join(repo.path, "draft.txt"), "draft");
    snapshotTurn(repo, 2_000);
    git(repo.path, "add . && git -c user.name=a -c user.email=a@a commit -q -m later");
    writeFileSync(join(repo.path, "app.txt"), "much later");
    writeFileSync(join(repo.path, "later.txt"), "later");
    snapshotTurn(repo, 10_000, "side");
    return Effect.gen(function* () {
      const { prepared, completion } = yield* prepare(repo);
      expect(completion()).toMatchObject({ featureBranch: "autopr/fix", headSha: head });
      expect([read(repo, "app.txt"), read(repo, "draft.txt")]).toEqual(["at the fork point", "draft"]);
      expect(existsSync(join(repo.path, "later.txt"))).toBe(false);
      expect(git(repo.path, "status --porcelain")).toBe("M app.txt\n?? draft.txt");
      expect(prepared.machineContext).toContain("as they were after the last reply above");
    });
  });

  it.effect("starts a fresh machine from the source's pushed branch, or from base when it was never pushed", () => {
    const pushedRepo = remote();
    git(pushedRepo.seed, "checkout -q -b autopr/source");
    const pushed = pushedRepo.commit("work");
    git(pushedRepo.seed, "push -q origin autopr/source");
    const unpushed = remote();
    return Effect.gen(function* () {
      const fromBranch = yield* prepare(pushedRepo);
      expect(fromBranch.completion()).toMatchObject({ featureBranch: "autopr/fix", headSha: pushed });
      expect(fromBranch.completion()?.upstreamBranch).toBeUndefined();
      expect(fromBranch.prepared.machineContext).toContain("pushed branch autopr/source");

      const fromBase = yield* prepare(unpushed);
      expect(fromBase.completion()).toMatchObject({ headSha: git(unpushed.seed, "rev-parse HEAD") });
      expect(fromBase.prepared.machineContext).toContain("starts from main without that work");
    });
  });
});
