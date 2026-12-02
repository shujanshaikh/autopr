import { vi } from "vite-plus/test";

const fakes = vi.hoisted(() => ({
  machine: undefined as unknown,
  model: undefined as unknown,
  revoked: [] as unknown[],
}));

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("@trigger.dev/sdk", () => ({
  idempotencyKeys: { create: vi.fn(async (parts: string[]) => parts.join(":")) },
  tasks: { trigger: vi.fn(async () => ({ id: "run-1" })) },
}));
vi.mock("#/lib/thread-machine-server", () => ({
  prepareThreadMachine: () => fakes.machine,
}));
vi.mock("#/lib/pull-request-ci-server", async () => {
  const { Effect } = await import("effect");
  return { loadThreadPullRequestCiContext: () => Effect.succeed(undefined) };
});
vi.mock("#/lib/agent-auth-server", () => ({
  createAgentModelOptions: () => fakes.model,
}));
vi.mock("#/lib/agent-auth-runtime-server", async () => {
  const { Effect } = await import("effect");
  return { revokeAgentModelGrant: (model: unknown) => Effect.sync(() => void fakes.revoked.push(model)) };
});

import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { describe, expect, it } from "@effect/vitest";
import { getFunctionName, type FunctionReference } from "convex/server";
import { Cause, Clock, Duration, Effect, Exit, Fiber, Layer, Option, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { beforeEach } from "vite-plus/test";

import { ApiError } from "./api-route-server";
import { startThreadAgentTurn } from "./agent-turn-start-server";
import { ConvexServer } from "./convex-server";
import { saveHarnessKey } from "./harness-keys-server";
import { WorkOSSession } from "./workos-session";
import { fakeWorkOSLayer, resetFakeVault } from "./workos-vault-store.fake";

const project = { projectId: "project-1", repoFullName: "acme/widget", cloneUrl: "https://github.com/acme/widget.git" } as Doc<"projects">;
const thread = { threadId: "thread-1", projectId: "project-1", title: "Fix" } as Doc<"threads">;
const grant = {
  provider: "openai-codex",
  modelId: "gpt-5",
  reasoningEffort: "medium",
  credentialsGrantId: "grant-1",
  credentialsGrantContext: { userId: "user-1", taskId: "agent", contextId: "context" },
};
const machine = {
  thread,
  workspace: { worktreePath: "/home/user/widget", featureBranch: "autopr/fix", baseBranch: "main" },
  sandbox: { sandboxId: "machine-1" },
  machineContext: "",
};

const message = { id: "user-1", role: "user" as const, parts: [{ type: "text" as const, text: "Fix it" }] };

const answers: Record<string, (args: Record<string, unknown>) => unknown> = {
  "projects:get": () => project,
  "threads:get": () => thread,
  "userSettings:get": () => null,
  "messages:createTurn": (args) => args.assistantMessageId,
  "messages:listByThreadHydrated": () => [],
  "threads:markRunStarted": () => null,
};

const convex = (() => {
  const call = (ref: FunctionReference<"query" | "mutation" | "action">, args: Record<string, unknown>) => Effect.suspend(() => {
    const answer = answers[getFunctionName(ref)];
    return answer ? Effect.sync(() => answer(args)) : Effect.die(new Error(`Unexpected Convex call ${getFunctionName(ref)}`));
  });
  return { query: call, mutation: call, action: call } as never;
})();

const auth = { user: { id: "user-1" }, accessToken: Redacted.make("token"), sessionId: "s" };
const services = Layer.mergeAll(fakeWorkOSLayer, WorkOSSession.layerTest(Option.some(auth as never)));

const startTurn = startThreadAgentTurn(new Request("https://autopr.test"), { projectId: "project-1", threadId: "thread-1" }, { message }).pipe(
  Effect.provideService(ConvexServer, convex),
  Effect.provide(services),
);

beforeEach(() => {
  fakes.revoked.length = 0;
  resetFakeVault();
});

const settleVaultReads = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50)));

const withOpenAIKey = saveHarnessKey("user-1", "openai", "sk-test-1234").pipe(Effect.provide(fakeWorkOSLayer));

describe("startThreadAgentTurn", () => {
  it.effect("asks for an API key before it prepares a machine when the user has none", () => Effect.gen(function* () {
    fakes.machine = Effect.die(new Error("prepared a machine without a key"));
    const exit = yield* Effect.exit(startTurn as Effect.Effect<unknown, unknown>);
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({ code: "HARNESS_KEY_MISSING" });
  }));

  it.effect("issues model credentials while the thread machine is prepared", () => Effect.gen(function* () {
    yield* withOpenAIKey;
    const issuedAt: number[] = [];
    fakes.machine = Effect.as(Effect.sleep(Duration.seconds(1)), machine);
    fakes.model = Clock.currentTimeMillis.pipe(
      Effect.tap((now) => Effect.sync(() => issuedAt.push(now))),
      Effect.andThen(Effect.sleep(Duration.seconds(1))),
      Effect.as(grant),
    );
    const started = yield* Effect.forkChild(startTurn as Effect.Effect<unknown, unknown>);
    yield* settleVaultReads;
    yield* TestClock.adjust(Duration.seconds(2));
    expect(yield* Fiber.join(started)).toMatchObject({ runId: "run-1" });
    expect(issuedAt).toEqual([0]);
  }));

  it.effect("revokes the issued credentials when the thread machine cannot be prepared", () => Effect.gen(function* () {
    yield* withOpenAIKey;
    const unavailable = new ApiError({ status: 409, code: "THREAD_MACHINE_NOT_READY", message: "Not ready." });
    fakes.machine = Effect.andThen(Effect.sleep(Duration.millis(10)), Effect.fail(unavailable));
    fakes.model = Effect.as(Effect.sleep(Duration.seconds(1)), grant);
    const started = yield* Effect.forkChild(startTurn as Effect.Effect<unknown, unknown>);
    yield* settleVaultReads;
    yield* TestClock.adjust(Duration.seconds(1));
    const exit = yield* Fiber.await(started);
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBe(unavailable);
    expect(fakes.revoked).toEqual([grant]);
  }));
});
