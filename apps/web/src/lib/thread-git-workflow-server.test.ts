import { vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));

import { ChatGPTHandler } from "@autopr/chatgpt/server";
import { Sandboxes, type SandboxHandle, type SdkSandboxHandle } from "@autopr/agent/sandbox";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { assert, describe, it } from "@effect/vitest";
import { getFunctionName, type FunctionReference } from "convex/server";
import { Effect, Exit, Fiber, Layer, Option, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { HttpServerRequest } from "effect/http";

import { publishAutomaticTurn } from "./autopilot-server";
import { ConvexServer } from "./convex-server";
import { type CreatedGithubPullRequest, GithubApi } from "./github-api";
import { GithubAccount, GithubApp } from "./github-oauth-server";
import { threadGitLock } from "./thread-git-mutation-server";
import { runThreadGitWorkflow } from "./thread-git-workflow-server";
import { WorkOSClient } from "./workos-client";
import { WorkOSSession } from "./workos-session";

type Answers = Record<string, (args: Record<string, unknown>) => unknown>;

function fakeConvex(answers: Answers) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const call = (ref: FunctionReference<"query" | "mutation" | "action">, args: Record<string, unknown>) => Effect.suspend(() => {
    const name = getFunctionName(ref);
    calls.push({ name, args });
    const answer = answers[name];
    if (!answer) return Effect.die(new Error(`Unexpected Convex call ${name}`));
    const value = answer(args);
    return Effect.isEffect(value) ? value : Effect.succeed(value);
  });
  const convex = { query: call, mutation: call, action: call } as unknown as ConvexServer["Service"];
  return { calls, names: () => calls.map((entry) => entry.name), layer: Layer.succeed(ConvexServer, convex) };
}

const request = HttpServerRequest.fromWeb(new Request("http://autopr.test/api/project/project-1/thread/thread-1"));

describe("threadGitLock", () => {
  it.effect("fails with the running action when another operation holds the lock", () => {
    const convex = fakeConvex({ "threads:beginGitMutation": () => ({ acquired: false, activeAction: "commit_push" }) });
    return Effect.gen(function* () {
      const failure = yield* Effect.flip(Effect.scoped(threadGitLock("thread-1", "pull")));
      assert.strictEqual(failure._tag, "ThreadGitMutationConflictError");
      assert.deepStrictEqual(convex.names(), ["threads:beginGitMutation"]);
    }).pipe(Effect.provide(convex.layer), Effect.provideService(HttpServerRequest.HttpServerRequest, request));
  });

  it.effect("releases the lock when the work under it fails", () => {
    const convex = fakeConvex({
      "threads:beginGitMutation": () => ({ acquired: true }),
      "threads:endGitMutation": () => null,
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(Effect.scoped(Effect.andThen(threadGitLock("thread-1", "rename_branch"), Effect.fail("boom"))));
      assert.isTrue(Exit.isFailure(exit));
      assert.deepStrictEqual(convex.names(), ["threads:beginGitMutation", "threads:endGitMutation"]);
      assert.strictEqual(convex.calls[1]?.args.mutationId, convex.calls[0]?.args.mutationId);
    }).pipe(Effect.provide(convex.layer), Effect.provideService(HttpServerRequest.HttpServerRequest, request));
  });
});

const project = {
  projectId: "project-1",
  repoOwner: "acme",
  repoName: "widget",
} as Doc<"projects">;

const thread = {
  threadId: "thread-1",
  projectId: "project-1",
  title: "Fix the widget",
  workspaceMode: "worktree",
  worktreeStatus: "ready",
  baseBranch: "main",
  featureBranch: "autopr/fix-widget",
  worktreePath: "/home/.autopr/worktrees/widget/fix-widget",
} as Doc<"threads">;

const operation = {
  operationId: "operation-1",
  requestedAction: "commit",
  status: "running",
  phaseResults: [],
} as unknown as Doc<"gitOperations">;

function sandboxOnBranch(branch: string, porcelain = "", sandboxId = "sandbox-1") {
  const sdk = {
    run: async (command: string) => ({
      exitCode: 0,
      stdout: command === "git branch --show-current" ? `${branch}\n` : command === "git rev-parse HEAD" ? "abc\n" : porcelain,
    }),
  } as unknown as SdkSandboxHandle;
  const sandbox = { provider: "daytona", id: sandboxId } as SandboxHandle;
  return Layer.mock(Sandboxes)({
    connect: (options) => Effect.sync(() => {
      assert.strictEqual(options.sandboxId, sandboxId);
      return { sandbox, sdk };
    }),
  });
}

const workflowLayer = (convex: Layer.Layer<ConvexServer>, user: Option.Option<{ email: string }>, sandboxes: Layer.Layer<Sandboxes>) =>
  Layer.mergeAll(
    convex,
    sandboxes,
    WorkOSSession.layerTest(Option.map(user, (signedIn) => ({
      user: { id: "user-1", firstName: "Ada", lastName: "Lovelace", ...signedIn } as never,
      accessToken: Redacted.make("access-token"),
      sessionId: "session-1",
    }))),
    Layer.mock(GithubApi)({}),
    Layer.mock(GithubApp)({}),
    Layer.mock(GithubAccount)({}),
  );

const runCommit = runThreadGitWorkflow({
  request: new Request("http://autopr.test/api/project/project-1/thread/thread-1", { method: "POST" }),
  project,
  thread,
  sandbox: { sandboxId: "sandbox-1", sandboxProvider: "daytona" },
  input: { operationId: "operation-1", action: "commit" },
}).pipe(
  Effect.provideService(HttpServerRequest.HttpServerRequest, request),
  Effect.provide(Layer.mergeAll(
    WorkOSClient.layerTest({}),
    Layer.succeed(ChatGPTHandler, {} as ChatGPTHandler["Service"]),
  )),
);

describe("runThreadGitWorkflow", () => {
  it.effect("records a failure before the first phase and releases the operation lease", () => {
    const convex = fakeConvex({
      "threads:beginGitOperation": () => ({ acquired: true, operation }),
      "threads:failGitOperation": () => null,
      "threads:releaseGitOperationLease": () => null,
    });
    return Effect.gen(function* () {
      const response = yield* runCommit;
      assert.strictEqual(response.status, 500);
      const body = yield* Effect.promise(() => response.json());
      assert.strictEqual(body.error.code, "UNAUTHORIZED");
      assert.isUndefined(body.operation);
      assert.deepStrictEqual(convex.names(), [
        "threads:beginGitOperation",
        "threads:failGitOperation",
        "threads:releaseGitOperationLease",
      ]);
      assert.deepInclude(convex.calls[1]?.args.failure, { phase: "validate" });
    }).pipe(Effect.provide(workflowLayer(convex.layer, Option.none(), Layer.mock(Sandboxes)({}))));
  });

  it.effect("records a failing phase, releases the lease, and answers with the latest operation", () => {
    const convex = fakeConvex({
      "threads:beginGitOperation": () => ({ acquired: true, operation }),
      "threads:startGitOperationPhase": () => null,
      "threads:failGitOperation": () => null,
      "threads:releaseGitOperationLease": () => null,
      "threads:getGitOperation": () => ({ ...operation, status: "failed" }),
    });
    return Effect.gen(function* () {
      const response = yield* runCommit;
      assert.strictEqual(response.status, 500);
      const body = yield* Effect.promise(() => response.json());
      assert.strictEqual(body.error.code, "BRANCH_MISMATCH");
      assert.isFalse(body.error.retryable);
      assert.strictEqual(body.operation.status, "failed");
      assert.deepStrictEqual(convex.names(), [
        "threads:beginGitOperation",
        "threads:startGitOperationPhase",
        "threads:failGitOperation",
        "threads:releaseGitOperationLease",
        "threads:getGitOperation",
      ]);
    }).pipe(Effect.provide(workflowLayer(convex.layer, Option.some({ email: "ada@example.com" }), sandboxOnBranch("main"))));
  });

  it.effect("answers a held lock without starting an operation", () => {
    const convex = fakeConvex({
      "threads:beginGitOperation": () => ({ acquired: false, reason: "conflict", activeAction: "pull" }),
    });
    return Effect.gen(function* () {
      const response = yield* runCommit;
      assert.strictEqual(response.status, 409);
      assert.strictEqual((yield* Effect.promise(() => response.json())).code, "GIT_OPERATION_CONFLICT");
      assert.deepStrictEqual(convex.names(), ["threads:beginGitOperation"]);
    }).pipe(Effect.provide(workflowLayer(convex.layer, Option.none(), Layer.mock(Sandboxes)({}))));
  });
});

describe("publishAutomaticTurn", () => {
  const finished = {
    threadId: "thread-1",
    authorId: "user-1",
    pullRequestKey: "acme/widget#1",
    runId: "run-1",
    assistantMessageId: "assistant-1",
    automatic: true,
  };
  const answers = (sandboxStatus: string, machine?: { sandboxId: string; sandboxSource: "snapshot" }) => ({
    "threads:get": () => ({
      ...thread,
      ...machine,
      gitMutationId: "autopilot-run-1",
      gitMutationStartedAt: Date.now(),
      autopilot: { enabled: true, automaticAssistantMessageId: "assistant-1" },
    }),
    "projects:get": () => ({
      ...project,
      sandboxStatus,
      sandboxId: "sandbox-1",
      sandboxProvider: "daytona",
    }),
    "threads:reserveThreadSandbox": () => null,
    "threads:endGitMutation": () => null,
  });
  const publish = publishAutomaticTurn(finished).pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, request),
    Effect.provide(
      Layer.mergeAll(
        WorkOSClient.layerTest({}),
        Layer.succeed(ChatGPTHandler, {} as ChatGPTHandler["Service"]),
      ),
    ),
  );

  for (const [porcelain, action, machine] of [
    ["", "push", undefined],
    [" M widget.ts", "commit_push", { sandboxId: "thread-machine-1", sandboxSource: "snapshot" }],
  ] as const) {
    it.effect(`starts ${action} according to the workspace's uncommitted changes`, () => {
      const convex = fakeConvex({
        ...answers("ready", machine),
        "threads:beginGitOperation": () => ({ acquired: false, reason: "completed", operation }),
      });
      const sandboxId = machine?.sandboxId ?? "sandbox-1";
      return Effect.gen(function* () {
        yield* publish;
        assert.deepStrictEqual(convex.calls[2], {
          name: "threads:reserveThreadSandbox",
          args: { threadId: "thread-1", sandboxId },
        });
        assert.deepInclude(convex.calls[3]?.args, { operationId: "autopilot-run-1", action });
      }).pipe(
        Effect.provide(
          workflowLayer(
            convex.layer,
            Option.none(),
            sandboxOnBranch(thread.featureBranch!, porcelain, sandboxId),
          ),
        ),
      );
    });
  }

  for (const [sandboxStatus, stage] of [
    ["creating", "the sandbox is unready"],
    ["ready", "Git operation creation throws"],
  ] as const) {
    it.effect(`releases the publish lease when ${stage}`, () => {
      const convex = fakeConvex({
        ...answers(sandboxStatus),
        "threads:beginGitOperation": () => {
          throw new Error("Could not start");
        },
      });
      return Effect.gen(function* () {
        const result = yield* Effect.exit(publish);
        assert.isTrue(Exit.isFailure(result));
        assert.deepStrictEqual(convex.calls.at(-1), {
          name: "threads:endGitMutation",
          args: { threadId: "thread-1", mutationId: "autopilot-run-1" },
        });
      }).pipe(
        Effect.provide(
          workflowLayer(convex.layer, Option.none(), sandboxOnBranch(thread.featureBranch!)),
        ),
      );
    });
  }
});

const runCreatePr = (uploadScreenshots: () => unknown) => {
  const completed = (phase: string) => ({ phase, status: "succeeded", startedAt: 1, completedAt: 2 });
  const createPr = {
    ...operation,
    requestedAction: "create_pr",
    phaseResults: ["branch", "validate", "push"].map(completed),
    branch: "autopr/fix-widget",
    pullRequestTitle: "fix(widget): stop the flicker",
    pullRequestBody: "Stops the flicker.\n",
  } as unknown as Doc<"gitOperations">;
  const convex = fakeConvex({
    "threads:beginGitOperation": () => ({ acquired: true, operation: createPr }),
    "threads:startGitOperationPhase": () => null,
    "threads:markPullRequestCreating": () => null,
    "recordingArtifactActions:uploadScreenshots": uploadScreenshots,
    "threads:markPullRequestCreated": () => null,
    "threads:completeGitOperationPhase": () => null,
    "threads:completeGitOperation": () => null,
    "threads:getGitOperation": () => ({ ...createPr, status: "succeeded" }),
  });
  const bodies: string[] = [];
  const token = Redacted.make("token");
  const sdk = {
    run: async (command: string) => ({ exitCode: 0, stdout: command.startsWith("git rev-list --count") ? "1\n" : "" }),
    files: { write: async () => undefined, remove: async () => undefined },
  } as unknown as SdkSandboxHandle;
  const sandbox = { provider: "daytona", id: "sandbox-1" } as SandboxHandle;
  const layer = Layer.mergeAll(
    convex.layer,
    Layer.mock(Sandboxes)({ connect: () => Effect.succeed({ sandbox, sdk }) }),
    WorkOSSession.layerTest(Option.some({
      user: { id: "user-1", firstName: "Ada", lastName: "Lovelace", email: "ada@example.com" } as never,
      accessToken: Redacted.make("access-token"),
      sessionId: "session-1",
    })),
    Layer.mock(GithubApi)({
      userIdentity: () => Effect.succeed({ name: "Ada", email: "ada@example.com", username: "ada" }),
      pullRequestForBranch: () => Effect.succeed(undefined),
      createPullRequest: (_token, _owner, _repo, input) => Effect.sync(() => {
        bodies.push(input.body ?? "");
        return { number: 7, htmlUrl: "https://github.com/acme/widget/pull/7" } as CreatedGithubPullRequest;
      }),
    }),
    Layer.mock(GithubApp)({ repositoryTokenForFullName: () => Effect.succeed(token) }),
    Layer.mock(GithubAccount)({ oauthToken: () => Effect.succeed(token) }),
  );
  const run = Effect.gen(function* () {
    const response = yield* runThreadGitWorkflow({
      request: new Request("http://autopr.test/api/project/project-1/thread/thread-1", { method: "POST" }),
      project,
      thread,
      sandbox: { sandboxId: "sandbox-1", sandboxProvider: "daytona" },
      input: { operationId: "operation-1", action: "create_pr" },
    });
    return { status: response.status, bodies, calls: convex.calls };
  });
  return run.pipe(
    Effect.provideService(HttpServerRequest.HttpServerRequest, request),
    Effect.provide(Layer.mergeAll(
      layer,
      WorkOSClient.layerTest({}),
      Layer.succeed(ChatGPTHandler, {} as ChatGPTHandler["Service"]),
    )),
  );
};

describe("pull request screenshots", () => {
  it.effect("attaches the workspace screenshots to a new pull request", () => Effect.gen(function* () {
    const result = yield* runCreatePr(() => [
      { fileName: "after.png", url: "https://convex.site/pr-screenshots/thread-1/abc" },
    ]);
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(result.bodies, [
      "Stops the flicker.\n\n## Screenshots\n\n![after.png](https://convex.site/pr-screenshots/thread-1/abc)",
    ]);
    assert.deepInclude(result.calls, {
      name: "recordingArtifactActions:uploadScreenshots",
      args: { projectId: "project-1", threadId: "thread-1" },
    });
  }));

  it.effect("opens the pull request without screenshots when the upload hangs", () => Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(runCreatePr(() => Effect.never));
    yield* TestClock.adjust("31 seconds");
    const result = yield* Fiber.join(fiber);
    assert.strictEqual(result.status, 200);
    assert.deepStrictEqual(result.bodies, ["Stops the flicker.\n"]);
  }));
});
