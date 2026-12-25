import { vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("#/lib/harness-text-server", () => ({ generateHarnessText: vi.fn() }));

import { Sandboxes, type SandboxHandle, type SdkSandboxHandle } from "@autopr/agent/sandbox";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { createThreadFeatureBranch, DEFAULT_THREAD_TITLE } from "@autopr/backend/convex/lib/threadWorktree";
import { DEFAULT_USER_PREFERENCES, type UserPreferences } from "@autopr/backend/convex/lib/userPreferences";
import { describe, expect, it } from "@effect/vitest";
import { getFunctionName, type FunctionReference } from "convex/server";
import { Effect, Layer, Option, Redacted } from "effect";
import { HttpServerRequest } from "effect/http";
import { beforeEach } from "vite-plus/test";

import { ConvexServer } from "./convex-server";
import { GithubApi } from "./github-api";
import { GithubAccount } from "./github-oauth-server";
import { generateHarnessText } from "./harness-text-server";
import { nameThread } from "./thread-naming-server";
import { WorkOSSession } from "./workos-session";
import { fakeWorkOSLayer } from "./workos-vault-store.fake";

const temporary = createThreadFeatureBranch(DEFAULT_THREAD_TITLE, "thread-1");
const project = { projectId: "project-1", repoOwner: "acme", repoName: "widget" } as Doc<"projects">;
const checkedOut = { worktreeStatus: "ready", sandboxId: "machine-1", baseBranch: "main", worktreePath: "/home/user/widget", headSha: "abc" } as const;

function setup(
  state: Partial<Doc<"threads">>,
  options: { readyOnceTitled?: boolean; preferences?: Partial<UserPreferences> } = {},
) {
  let thread = {
    threadId: "thread-1", projectId: "project-1", title: DEFAULT_THREAD_TITLE, featureBranch: temporary, worktreeStatus: "provisioning", ...state,
  } as Doc<"threads">;
  const calls: string[] = [];
  const commands: string[] = [];
  const answers: Record<string, (args: Record<string, unknown>) => unknown> = {
    "threads:get": () => thread,
    "userSettings:get": () => ({ favoriteModelKeys: [], ...DEFAULT_USER_PREFERENCES, ...options.preferences }),
    "threads:updateGeneratedTitle": ({ title }) => {
      thread = { ...thread, title: title as string, ...(options.readyOnceTitled ? checkedOut : {}) };
      return true;
    },
    "threads:claimFeatureBranchBeforeCheckout": ({ preferredBranch }) => {
      thread = { ...thread, featureBranch: preferredBranch as string };
      return preferredBranch;
    },
    "threads:beginGitMutation": () => ({ acquired: true }),
    "threads:endGitMutation": () => null,
    "threads:reserveThreadSandbox": () => null,
    "threads:listFeatureBranchesByProject": () => [],
    "threads:updateGeneratedFeatureBranch": ({ featureBranch }) => {
      thread = { ...thread, featureBranch: featureBranch as string };
      return true;
    },
  };
  const call = (ref: FunctionReference<"query" | "mutation">, args: Record<string, unknown>) => Effect.sync(() => {
    const name = getFunctionName(ref);
    calls.push(name);
    return answers[name]!(args);
  });
  const sdk = {
    run: async (command: string) => {
      commands.push(command);
      return { exitCode: 0, stdout: command.includes("--show-current") ? `${thread.featureBranch}\n` : "", stderr: "" };
    },
    files: { write: async () => undefined, remove: async () => undefined },
  } as unknown as SdkSandboxHandle;
  const layer = Layer.mergeAll(
    Layer.succeed(ConvexServer, { query: call, mutation: call, action: call } as unknown as ConvexServer["Service"]),
    Layer.mock(Sandboxes)({ connect: () => Effect.succeed({ sandbox: { id: "machine-1" } as SandboxHandle, sdk }) }),
    Layer.mock(GithubAccount)({ oauthToken: () => Effect.succeed(Redacted.make("token")) }),
    WorkOSSession.layerTest(Option.some({ user: { id: "owner" }, accessToken: Redacted.make("token"), sessionId: "s" } as never)),
    Layer.mock(GithubApi)({ branchNamesStartingWith: () => Effect.succeed([]) }),
    fakeWorkOSLayer,
    Layer.succeed(HttpServerRequest.HttpServerRequest, HttpServerRequest.fromWeb(new Request("http://autopr.test/"))),
  );
  const name = Effect.suspend(() => nameThread(project, thread, "Make the dashboard load faster")).pipe(Effect.provide(layer));
  return { name, calls, commands, thread: () => thread };
}

describe("nameThread", () => {
  beforeEach(() => {
    vi.mocked(generateHarnessText).mockReset().mockReturnValue(
      Effect.succeed('{"title":"Speed up dashboard loading","branch":"faster dashboard"}') as ReturnType<typeof generateHarnessText>,
    );
  });

  it.effect("names the thread and its branch with one model call, without the machine, while it is still being prepared", () => {
    const naming = setup({});
    return Effect.gen(function* () {
      expect(yield* naming.name).toEqual({ title: "Speed up dashboard loading", updated: true, branch: "autopr/faster-dashboard" });
      expect(generateHarnessText).toHaveBeenCalledTimes(1);
      expect(naming.commands).toEqual([]);
    });
  });

  it.effect("renames the checked-out branch with the same model call when the machine is ready first", () => {
    const naming = setup({}, { readyOnceTitled: true });
    return Effect.gen(function* () {
      expect(yield* naming.name).toMatchObject({ branch: "autopr/faster-dashboard" });
      expect(generateHarnessText).toHaveBeenCalledTimes(1);
      expect(naming.calls).not.toContain("threads:claimFeatureBranchBeforeCheckout");
      expect(naming.commands.some((command) => command.includes("branch -m"))).toBe(true);
    });
  });

  it.effect("names a leftover temporary branch from the title it already has, without a model call", () => {
    const naming = setup({ ...checkedOut, title: "Speed up dashboard loading" });
    return Effect.gen(function* () {
      expect(yield* naming.name).toMatchObject({ updated: false, branch: "autopr/speed-up-dashboard-loading" });
      expect(generateHarnessText).not.toHaveBeenCalled();
    });
  });

  it.effect("asks the model for a work-type prefix when the user picked semantic branch names", () => {
    vi.mocked(generateHarnessText).mockReturnValue(
      Effect.succeed('{"title":"Speed up dashboard loading","branch":"perf/faster-dashboard"}') as ReturnType<typeof generateHarnessText>,
    );
    const naming = setup({}, { preferences: { branchNaming: "semantic" } });
    return Effect.gen(function* () {
      expect(yield* naming.name).toMatchObject({ branch: "perf/faster-dashboard" });
      expect(vi.mocked(generateHarnessText).mock.calls[0]?.[0].prompt).toContain("fix/login-timeout");
    });
  });

  it.effect("still names a titled thread's leftover branch with the model when the user picked semantic names", () => {
    vi.mocked(generateHarnessText).mockReturnValue(
      Effect.succeed('{"title":"Ignored","branch":"fix/dashboard-timeout"}') as ReturnType<typeof generateHarnessText>,
    );
    const naming = setup({ ...checkedOut, title: "Speed up dashboard loading" }, { preferences: { branchNaming: "semantic" } });
    return Effect.gen(function* () {
      expect(yield* naming.name).toMatchObject({ title: "Speed up dashboard loading", updated: false, branch: "fix/dashboard-timeout" });
      expect(generateHarnessText).toHaveBeenCalledTimes(1);
    });
  });
});
