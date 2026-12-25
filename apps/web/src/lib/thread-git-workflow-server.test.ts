import { vi } from "vite-plus/test";

vi.mock("@tanstack/react-start/server-only", () => ({}));

import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BoatApi, Sandboxes, type SandboxHandle, type SdkSandboxHandle } from "@autopr/agent/sandbox";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import type { GitWorkflowAction } from "@autopr/backend/convex/lib/gitWorkflow";
import { assert, describe, expect, it } from "@effect/vitest";
import { getFunctionName, type FunctionReference } from "convex/server";
import { Deferred, Effect, Exit, Fiber, Layer, Option, Redacted } from "effect";
import { HttpServerRequest } from "effect/http";

import { ConvexServer } from "./convex-server";
import { GithubApi, GithubConnectionError } from "./github-api";
import { GithubAccount } from "./github-oauth-server";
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
    Layer.mock(GithubApi)({
      userIdentity: () => Effect.succeed({ username: "ada-gh", name: "Ada", email: "ada@example.com" }),
      requireWriteAccess: (_token, owner, repo) =>
        Effect.fail(new GithubConnectionError({ message: `Your GitHub account cannot push to ${owner}/${repo}.` })),
    }),
    Layer.mock(GithubAccount)({ oauthToken: () => Effect.succeed(Redacted.make("user-token")) }),
  );

const runAction = (thread: Doc<"threads">, action: GitWorkflowAction) => runThreadGitWorkflow({
  request: new Request("http://autopr.test/api/project/project-1/thread/thread-1", { method: "POST" }),
  project,
  thread,
  sandbox: { sandboxId: "sandbox-1" },
  input: { operationId: "operation-1", action },
}).pipe(
  Effect.provideService(HttpServerRequest.HttpServerRequest, request),
  Effect.provide(Layer.mergeAll(
    WorkOSClient.layerTest({}),
    Layer.succeed(BoatApi, {} as BoatApi["Service"]),
  )),
);

const commitThread = (thread: Doc<"threads">) => runAction(thread, "commit");
const runCommit = commitThread(thread);

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd, encoding: "utf8" });

const worktree = Effect.acquireRelease(
  Effect.sync(() => {
    const path = mkdtempSync(join(tmpdir(), "git-workflow-"));
    git(path, "init", "-q", "-b", "autopr/fix-widget");
    writeFileSync(join(path, "widget.ts"), "one\n");
    git(path, "add", ".");
    git(path, "commit", "-qm", "base");
    return path;
  }),
  (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
);

const localSandbox = (onCommand: () => void) => Layer.mock(Sandboxes)({
  connect: () => Effect.succeed({
    sandbox: { id: "sandbox-1" } as SandboxHandle,
    sdk: {
      run: async (command: string, options: { cwd: string }) => {
        onCommand();
        const result = spawnSync("sh", ["-c", command], { cwd: options.cwd, encoding: "utf8" });
        return { exitCode: result.status ?? 1, stdout: result.stdout, stderr: result.stderr };
      },
    } as unknown as SdkSandboxHandle,
  }),
});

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

  it.effect("releases the acquired attempt when recording a validation failure is interrupted", () => Effect.gen(function* () {
    const convex = fakeConvex({
      "threads:beginGitOperation": () => ({ acquired: true, operation }),
      "threads:failGitOperation": () => Effect.interrupt,
      "threads:releaseGitOperationLease": () => null,
    });
    const exit = yield* Effect.exit(runCommit.pipe(
      Effect.provide(workflowLayer(convex.layer, Option.none(), sandboxOnBranch("main"))),
    ));
    assert.isTrue(Exit.hasInterrupts(exit));
    expect(convex.calls.slice(1)).toMatchObject([
      { name: "threads:failGitOperation", args: { attempt: operation.attempt, failure: { phase: "validate" } } },
      { name: "threads:releaseGitOperationLease", args: { attempt: operation.attempt } },
    ]);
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

  it.effect.each(["push", "create_pr", "commit_push", "push_create_pr", "commit_push_create_pr"] as const)(
    "refuses %s before touching the machine when the user cannot push",
    (action) => {
      const failures: unknown[] = [];
      const convex = fakeConvex({
        "threads:beginGitOperation": () => ({ acquired: true, operation: { ...operation, requestedAction: action } }),
        "threads:failGitOperation": ({ failure }) => {
          failures.push(failure);
          return null;
        },
        "threads:releaseGitOperationLease": () => null,
      });
      return Effect.gen(function* () {
        const response = yield* runAction(thread, action);
        assert.strictEqual(response.status, 500);
        expect(failures).toMatchObject([{ phase: "validate", message: "Your GitHub account cannot push to acme/widget." }]);
      }).pipe(Effect.provide(workflowLayer(convex.layer, Option.some({ email: "ada@example.com" }), Layer.mock(Sandboxes)({}))));
    },
  );

  const commitWorktree = Effect.fnUntraced(function* (path: string, beforeValidate: () => void, phaseResults: unknown[] = []) {
    const failures: unknown[] = [];
    const commit: { commands: number; result?: unknown } = { commands: 0 };
    let running: unknown;
    const convex = fakeConvex({
      "threads:beginGitOperation": () => ({ acquired: true, operation: { ...operation, phaseResults, commitMessage: "fix: widget" } }),
      "threads:startGitOperationPhase": ({ phase }) => {
        running = phase;
        if (phase === "validate") beforeValidate();
        return null;
      },
      "threads:completeGitOperationPhase": ({ result }) => {
        if (running === "commit") commit.result = result;
        return null;
      },
      "threads:markChangesCommitted": () => null,
      "threads:completeGitOperation": () => null,
      "threads:failGitOperation": ({ failure }) => {
        failures.push(failure);
        return null;
      },
      "threads:releaseGitOperationLease": () => null,
      "threads:getGitOperation": () => operation,
    });
    const response = yield* commitThread({ ...thread, worktreePath: path }).pipe(
      Effect.provide(workflowLayer(convex.layer, Option.some({ email: "ada@example.com" }), localSandbox(() => {
        if (running === "commit") commit.commands += 1;
      }))),
    );
    return { status: response.status, failures, commit };
  });

  it.effect("commits the validated changes", () => Effect.gen(function* () {
    const path = yield* worktree;
    const result = yield* commitWorktree(path, () => writeFileSync(join(path, "widget.ts"), "two\n"));
    expect(result).toMatchObject({
      status: 200,
      failures: [],
      commit: { commands: 1, result: { status: "succeeded", summary: `Committed files as ${git(path, "rev-parse", "HEAD").slice(0, 7)}` } },
    });
    assert.strictEqual(git(path, "log", "--format=%s"), "fix: widget\nbase\n");
    assert.strictEqual(git(path, "status", "--porcelain"), "");
  }).pipe(Effect.scoped));

  it.effect("reuses the commit when a retry finds the changes already committed", () => Effect.gen(function* () {
    const path = yield* worktree;
    const done = [{ phase: "branch", status: "succeeded" }, { phase: "validate", status: "succeeded" }];
    expect(yield* commitWorktree(path, () => {}, done)).toMatchObject({
      status: 200,
      failures: [],
      commit: { commands: 1, result: { status: "skipped", summary: `Reused commit ${git(path, "rev-parse", "HEAD").slice(0, 7)}` } },
    });
    assert.strictEqual(git(path, "log", "--format=%s"), "base\n");
  }).pipe(Effect.scoped));

  it.effect("refuses in the validate phase with a code and message for each problem", () => Effect.gen(function* () {
    const path = yield* worktree;
    expect(yield* commitWorktree(path, () => {})).toMatchObject({
      status: 409,
      failures: [{ phase: "validate", code: "NO_CHANGES", message: "There are no workspace changes to commit." }],
    });
    expect(yield* commitWorktree(path, () => writeFileSync(join(path, "widget.ts"), "two \n"))).toMatchObject({
      status: 500,
      failures: [{
        phase: "validate",
        code: "GIT_COMMAND_FAILED",
        message: "Git validation found whitespace or conflict-marker errors.",
        diagnostics: "widget.ts:1: trailing whitespace.\n+two",
      }],
    });
    expect(yield* commitWorktree(path, () => git(path, "checkout", "-qb", "other"))).toMatchObject({
      status: 500,
      failures: [{ phase: "validate", code: "BRANCH_CHANGED", message: "The thread branch changed during the operation." }],
    });
  }).pipe(Effect.scoped));
});
