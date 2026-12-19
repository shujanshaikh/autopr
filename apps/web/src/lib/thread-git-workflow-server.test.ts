import { vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));

import { BoatApi, Sandboxes, type SandboxHandle, type SdkSandboxHandle } from "@autopr/agent/sandbox";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { fakeDb, handlerOf } from "@autopr/backend/convex/lib/fakeDb.test-helper";
import { beginGitOperation, failGitOperation, releaseGitOperationLease } from "@autopr/backend/convex/threads";
import { assert, describe, expect, it } from "@effect/vitest";
import { getFunctionName, type FunctionReference } from "convex/server";
import { Deferred, Effect, Exit, Fiber, Layer, Option, Redacted } from "effect";
import { HttpServerRequest } from "effect/http";

import { ConvexServer } from "./convex-server";
import { GithubApi } from "./github-api";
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
  worktreeStatus: "ready",
  baseBranch: "main",
  featureBranch: "autopr/fix-widget",
  worktreePath: "/home/widget",
  headSha: "abc123",
  sandboxId: "sandbox-1",
} as Doc<"threads">;

const operation = {
  operationId: "operation-1",
  attempt: 2,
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
  const sandbox = { id: sandboxId } as SandboxHandle;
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
  sandbox: { sandboxId: "sandbox-1" },
  input: { operationId: "operation-1", action: "commit" },
}).pipe(
  Effect.provideService(HttpServerRequest.HttpServerRequest, request),
  Effect.provide(Layer.mergeAll(
    WorkOSClient.layerTest({}),
    Layer.succeed(BoatApi, {} as BoatApi["Service"]),
  )),
);

describe("runThreadGitWorkflow", () => {
  it.effect("releases a lease acquired while the request is being interrupted", () => Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const response = yield* Deferred.make<void>();
    const convex = fakeConvex({
      "threads:beginGitOperation": () => Effect.gen(function* () {
        yield* Deferred.succeed(started, undefined);
        yield* Deferred.await(response);
        return { acquired: true, operation };
      }),
      "threads:releaseGitOperationLease": () => null,
    });
    const running = yield* Effect.forkChild(runCommit.pipe(
      Effect.provide(workflowLayer(convex.layer, Option.none(), sandboxOnBranch("main"))),
    ));
    yield* Deferred.await(started);
    const interrupted = yield* Effect.forkChild(Fiber.interrupt(running), { startImmediately: true });
    yield* Deferred.succeed(response, undefined);
    yield* Fiber.join(interrupted);
    assert.deepStrictEqual(convex.names(), ["threads:beginGitOperation", "threads:releaseGitOperationLease"]);
    assert.strictEqual(convex.calls[1]?.args.attempt, operation.attempt);
  }));

  it.effect("keeps the retry locked when an interrupted validation failure arrives late", () => Effect.gen(function* () {
    const { db } = fakeDb({ threads: [{ ...thread, authorId: "owner" }] });
    const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } };
    const begin = handlerOf(beginGitOperation);
    const fail = handlerOf(failGitOperation);
    const release = handlerOf(releaseGitOperationLease);
    const pending = yield* Deferred.make<Parameters<typeof fail>[1]>();
    const convex = fakeConvex({
      "threads:beginGitOperation": (args) => Effect.promise(async () => begin(ctx, args as Parameters<typeof begin>[1])),
      "threads:failGitOperation": (args) =>
        Deferred.succeed(pending, args as Parameters<typeof fail>[1]).pipe(Effect.andThen(Effect.never)),
      "threads:releaseGitOperationLease": (args) => Effect.promise(async () => release(ctx, args as Parameters<typeof release>[1])),
    });
    const running = yield* Effect.forkChild(runCommit.pipe(
      Effect.provide(workflowLayer(convex.layer, Option.none(), sandboxOnBranch("main"))),
    ));
    const failure = yield* Deferred.await(pending);
    yield* Fiber.interrupt(running);
    expect(failure).toMatchObject({ attempt: 1, failure: { phase: "validate" } });

    yield* Effect.promise(async () => {
      const start = (operationId: string) =>
        begin(ctx, { threadId: thread.threadId, projectId: project.projectId, action: "commit", operationId });
      expect(await start(operation.operationId)).toMatchObject({ acquired: true, operation: { attempt: 2 } });
      await expect(fail(ctx, failure)).rejects.toMatchObject({ data: { code: "STALE_GIT_ATTEMPT" } });
      expect(await start("other")).toMatchObject({ acquired: false, reason: "conflict" });
    });
  }));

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
      assert.deepStrictEqual(convex.calls.slice(1, 4).map(({ args }) => args.attempt), [2, 2, 2]);
    }).pipe(Effect.provide(workflowLayer(convex.layer, Option.some({ email: "ada@example.com" }), sandboxOnBranch("main"))));
  });
});
