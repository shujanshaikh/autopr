import { vi } from "vite-plus/test";

const fakes = vi.hoisted(() => ({
  machine: undefined as unknown,
  retrieve: vi.fn(),
  triggered: [] as AgentTaskPayload[],
  catalogDown: false,
}));

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("@trigger.dev/sdk", () => ({
  runs: { retrieve: fakes.retrieve },
  idempotencyKeys: { create: vi.fn(async (parts: string[]) => parts.join(":")) },
  tasks: { trigger: vi.fn(async (_id: string, payload: AgentTaskPayload) => {
    fakes.triggered.push(payload);
    return { id: "run-1" };
  }) },
}));
vi.mock("#/lib/thread-machine-server", () => ({
  prepareThreadMachine: () => fakes.machine,
}));
vi.mock("#/lib/harness-catalog-server", async () => {
  const { Effect } = await import("effect");
  const { parseModelCatalog } = await import("@autopr/backend/convex/lib/agentModels");
  const catalog = parseModelCatalog({
    "claude-code": {
      default: "sonnet",
      models: [
        { id: "opus-5-5", sdkId: "claude-opus-5-5", label: "Opus 5.5", credentialIds: ["anthropic-api-key"], reasoningEffort: { supported: ["low", "high"], default: "high" } },
        { id: "sonnet", sdkId: "claude-sonnet-5", label: "Sonnet", credentialIds: ["anthropic-api-key"] },
      ],
    },
  });
  return { modelCatalog: () => Effect.suspend(() => fakes.catalogDown ? Effect.fail(new Error("catalog down")) : Effect.succeed(catalog)) };
});
vi.mock("#/lib/pull-request-ci-server", async () => {
  const { Effect } = await import("effect");
  return { loadThreadPullRequestCiContext: () => Effect.succeed(undefined) };
});
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { hashAgentPersistenceToken } from "@autopr/backend/convex/lib/agentPersistence";
import { fakeDb, handlerOf } from "@autopr/backend/convex/lib/fakeDb.test-helper";
import { DEFAULT_USER_PREFERENCES } from "@autopr/backend/convex/lib/userPreferences";
import { createTurn } from "@autopr/backend/convex/messages";
import { markRunStarted, markTaskTurnStartedInternal } from "@autopr/backend/convex/threads";
import { describe, expect, it } from "@effect/vitest";
import { getFunctionName, type FunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { Clock, Effect, Fiber, Layer, Option, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach } from "vite-plus/test";

import { startThreadAgentTurn } from "./agent-turn-start-server";
import { ConvexCallError, ConvexServer } from "./convex-server";
import { saveHarnessKey, updateChatGPT } from "./harness-keys-server";
import type { AgentTaskPayload } from "./trigger-agent-contract";
import { TriggerRuns } from "./trigger-agent-run-server";
import { WorkOSSession } from "./workos-session";
import { fakeWorkOSLayer, resetFakeVault } from "./workos-vault-store.fake";

const project = { projectId: "project-1", repoFullName: "acme/widget", cloneUrl: "https://github.com/acme/widget.git" } as Doc<"projects">;
const thread = {
  threadId: "thread-1", projectId: "project-1", title: "Fix",
  agentProvider: "anthropic", agentModel: "claude-opus-5-5",
} as Doc<"threads">;
const machine = {
  thread,
  workspace: { worktreePath: "/home/user/widget", featureBranch: "autopr/fix", baseBranch: "main" },
  sandbox: { sandboxId: "machine-1" },
  machineContext: "",
};

const message = {
  id: "user-1",
  role: "user" as const,
  parts: [
    { type: "text" as const, text: "Fix it" },
    {
      type: "file" as const, mediaType: "image/png", filename: "bug.png", url: "https://stale.test/bug.png",
      providerMetadata: { autopr: { r2Key: "uploads/bug.png" } },
    },
    { type: "file" as const, mediaType: "text/plain", filename: "notes.txt", url: "http://169.254.169.254/latest/meta-data" },
  ],
};

const answers: Record<string, (args: Record<string, unknown>) => unknown> = {
  "projects:get": () => project,
  "threads:get": () => thread,
  "userSettings:get": () => ({ ...DEFAULT_USER_PREFERENCES, favoriteModelKeys: [], commitStyle: "conventional" }),
  "messages:createTurn": (args) => args.assistantMessageId,
  "threads:markRunStarted": () => null,
  "threads:markRunFinished": () => null,
  "subagents:wakeTargets": () => null,
  "imageUploads:getUrls": () => [{ key: "uploads/bug.png", url: "https://r2.test/bug.png" }],
};

const convex = (() => {
  const call = (ref: FunctionReference<"query" | "mutation" | "action">, args: Record<string, unknown>) => Effect.suspend(() => {
    const answer = answers[getFunctionName(ref)];
    if (!answer) return Effect.die(new Error(`Unexpected Convex call ${getFunctionName(ref)}`));
    return Effect.tryPromise({ try: async () => answer(args), catch: (cause) => ConvexCallError.fromCause(cause) });
  });
  return { query: call, mutation: call, action: call } as never;
})();

const auth = { user: { id: "user-1" }, accessToken: Redacted.make("token"), sessionId: "s" };
const services = Layer.mergeAll(fakeWorkOSLayer, TriggerRuns.layer, WorkOSSession.layerTest(Option.some(auth as never)));

const startTurn = startThreadAgentTurn({ projectId: "project-1", threadId: "thread-1" }, { message }).pipe(
  Effect.provideService(ConvexServer, convex),
  Effect.provide(services),
) as Effect.Effect<unknown, unknown>;

beforeEach(() => {
  fakes.retrieve.mockReset();
  fakes.triggered.length = 0;
  fakes.catalogDown = false;
  resetFakeVault();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const withAnthropicKey = saveHarnessKey("user-1", "anthropic", "sk-ant-test-1234").pipe(Effect.provide(fakeWorkOSLayer));

describe("startThreadAgentTurn", () => {
  it.effect("waits for the grant owner when a duplicate reaches dispatch first", () => Effect.gen(function* () {
    yield* withAnthropicKey;
    fakes.machine = Effect.succeed(machine);
    const authorId = auth.user.id;
    const { db, rows } = fakeDb({ projects: [{ ...project, authorId }], threads: [{ ...thread, authorId }] });
    const ctx = { db, auth: { getUserIdentity: async () => ({ subject: authorId }) } };
    const reserve = handlerOf(createTurn);
    const markStarted = handlerOf(markRunStarted);
    const reserved = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const turn = vi.spyOn(answers, "messages:createTurn").mockImplementation(async (args) => {
      const id = await reserve(ctx, args as Parameters<typeof reserve>[1]);
      if (turn.mock.calls.length === 1) {
        reserved.resolve();
        await release.promise;
      }
      return id;
    });
    const get = vi.spyOn(answers, "threads:get").mockImplementation(() => structuredClone(rows("threads")[0]));
    vi.spyOn(answers, "threads:markRunStarted").mockImplementation((args) => markStarted(ctx, args as Parameters<typeof markStarted>[1]));
    const sign = vi.spyOn(answers, "imageUploads:getUrls");
    const owner = yield* Effect.forkChild(startTurn);
    yield* Effect.promise(() => reserved.promise);
    const duplicate = yield* Effect.forkChild(startTurn);
    yield* Effect.promise(() => vi.waitFor(() => expect(get).toHaveBeenCalledTimes(3)));
    yield* TestClock.adjust("5 seconds");
    expect(fakes.triggered).toHaveLength(0);
    release.resolve();
    const first = yield* Fiber.join(owner);
    yield* TestClock.adjust("2 seconds");
    expect(yield* Fiber.join(duplicate)).toEqual(first);
    expect(fakes.triggered).toHaveLength(1);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(rows("messages")).toHaveLength(2);
    const { assistantMessageId, persistenceToken } = fakes.triggered[0]!.options;
    const tokenHash = yield* hashAgentPersistenceToken(persistenceToken);
    expect(tokenHash).toBe(turn.mock.calls[0]?.[0].agentPersistenceTokenHash);

    const finish = vi.spyOn(answers, "threads:markRunFinished");
    fakes.retrieve.mockRejectedValueOnce({ status: 404 });
    expect(yield* startTurn).toEqual(first);
    expect(finish).not.toHaveBeenCalled();
    const start = handlerOf(markTaskTurnStartedInternal);
    expect(yield* Effect.promise(async () => start(ctx, { threadId: thread.threadId, assistantMessageId, runId: "run-1", tokenHash }))).toBe(true);
    expect(fakes.triggered).toHaveLength(1);
  }));

  it.effect("reconciles a missing run after the visibility grace and a mismatched run immediately", () => Effect.gen(function* () {
    yield* withAnthropicKey;
    fakes.machine = Effect.succeed(machine);
    const now = yield* Clock.currentTimeMillis;
    const get = vi.spyOn(answers, "threads:get");
    const finish = vi.spyOn(answers, "threads:markRunFinished");
    fakes.retrieve.mockRejectedValueOnce({ status: 404 })
      .mockResolvedValueOnce({ taskIdentifier: "autopr-agent", tags: ["project:project-1", "thread:other"] });
    for (const [runId, updatedAt] of [["missing", now - 30_000], ["mismatched", now]] as const) {
      get.mockReturnValueOnce({ ...thread, updatedAt, run: { status: "running", assistantMessageId: "previous", runId } });
      yield* startTurn;
      expect(finish).toHaveBeenCalledWith(expect.objectContaining({ threadId: thread.threadId, runId }));
    }
  }));

  describe("duplicate sends", () => {
    const assistantMessageId = "assistant-1";
    const runId = "original";
    const conflict = { status: 409, code: "AGENT_TURN_EXISTS" };

    beforeEach(async () => {
      await Effect.runPromise(withAnthropicKey);
      fakes.machine = Effect.succeed(machine);
      vi.spyOn(answers, "messages:createTurn").mockImplementation(() => {
        throw new ConvexError({ code: "AGENT_TURN_EXISTS", assistantMessageId });
      });
    });

    it.effect.each([250, 60_000])("bounds a stalled lookup with a %i ms lease", (expiresAt) => Effect.gen(function* () {
      const get = vi.spyOn(answers, "threads:get").mockReturnValueOnce(thread)
        .mockReturnValueOnce({ ...thread, run: { status: "queued", assistantMessageId, expiresAt }, lastRun: { runId: "previous" } })
        .mockReturnValue(Promise.withResolvers<never>().promise);
      const waiting = yield* Effect.forkChild(Effect.flip(startTurn));
      yield* Effect.promise(() => vi.waitFor(() => expect(get).toHaveBeenCalledTimes(2)));
      yield* TestClock.setTime(Math.min(expiresAt, 10_000) - 1);
      expect(get).toHaveBeenCalledTimes(3);
      expect(waiting.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(1);
      expect(yield* Fiber.join(waiting)).toMatchObject(conflict);
      expect(fakes.retrieve).not.toHaveBeenCalled();
      expect(fakes.triggered).toEqual([]);
    }));

    it.effect("rejects another active assistant", () => Effect.gen(function* () {
      vi.spyOn(answers, "threads:get").mockReturnValueOnce(thread)
        .mockReturnValue({ ...thread, run: { status: "running", assistantMessageId: "other", runId } });
      expect(yield* Effect.flip(startTurn)).toMatchObject(conflict);
      expect(fakes.triggered).toEqual([]);
    }));

    it.effect("only rejoins a finished run with verified assistant metadata", () => Effect.gen(function* () {
      vi.spyOn(answers, "threads:get").mockReturnValue({ ...thread, lastRun: { runId } });
      const run = { taskIdentifier: "autopr-agent", tags: ["project:project-1", "thread:thread-1"], isCompleted: true };
      fakes.retrieve.mockResolvedValueOnce({ ...run, metadata: { assistantMessageId } })
        .mockResolvedValueOnce({ ...run, metadata: { assistantMessageId: "other" } })
        .mockRejectedValueOnce(new Error("unavailable"));
      expect(yield* startTurn).toEqual({ assistantMessageId, runId });
      expect(yield* Effect.flip(startTurn)).toMatchObject(conflict);
      expect(yield* Effect.flip(startTurn)).toMatchObject(conflict);
      expect(fakes.triggered).toEqual([]);
    }));
  });

  it.effect("asks for an API key before it prepares a machine when the user has none", () => Effect.gen(function* () {
    fakes.machine = Effect.die(new Error("prepared a machine without a key"));
    expect(yield* Effect.flip(startTurn)).toMatchObject({ code: "HARNESS_KEY_MISSING" });
  }));

  it.effect("asks for the selected model's provider key even when the user has the other one", () => Effect.gen(function* () {
    yield* saveHarnessKey("user-1", "openai", "sk-test-1234").pipe(Effect.provide(fakeWorkOSLayer));
    fakes.machine = Effect.die(new Error("prepared a machine without a key"));
    expect(yield* Effect.flip(startTurn)).toMatchObject({ code: "HARNESS_KEY_MISSING", message: expect.stringContaining("Anthropic") });
  }));

  it.effect("sends the worker the new message, its files and the model, and never the key", () => Effect.gen(function* () {
    yield* withAnthropicKey;
    fakes.machine = Effect.succeed(machine);
    expect(yield* startTurn).toMatchObject({ runId: "run-1" });
    expect(fakes.triggered).toEqual([expect.objectContaining({
      options: expect.objectContaining({
        threadId: "thread-1",
        userId: "user-1",
        userMessageId: "user-1",
        model: { provider: "anthropic", modelId: "claude-opus-5-5", reasoningEffort: "high" },
        sandboxId: "machine-1",
        sandboxWorkDir: "/home/user/widget",
        repository: "acme/widget",
        sideThread: false,
        gitConventionsNote: expect.stringContaining("Conventional Commit"),
      }),
      prompt: { text: "Fix it", files: [{ url: "https://r2.test/bug.png", mediaType: "image/png", filename: "bug.png" }] },
    })]);
    expect(JSON.stringify(fakes.triggered)).not.toContain("sk-ant-test-1234");
  }));

  it.effect("starts a plan-only turn with the account catalog and keeps credentials out of the payload", () => Effect.gen(function* () {
    fakes.machine = Effect.succeed(machine);
    yield* updateChatGPT("user-1", () => Effect.succeed({
      id: "plan", clientId: "oaiapp_test", subject: "subject", accessToken: "secret-access", refreshToken: "secret-refresh",
      expiresAt: Date.now() + 3600000,
    })).pipe(Effect.provide(fakeWorkOSLayer));
    vi.stubEnv("CHATGPT_CLIENT_ID", "oaiapp_test");
    vi.stubEnv("CHATGPT_REDIRECT_URI", "https://app.test/api/harness/chatgpt");
    vi.stubGlobal("fetch", async () => Response.json({ models: [{ slug: "gpt-test", display_name: "Test", visibility: "list" }] }));
    try {
      yield* startThreadAgentTurn({ projectId: "project-1", threadId: "thread-1" }, { message, provider: "openai" }).pipe(
        Effect.provideService(ConvexServer, convex),
        Effect.provide(services),
      ) as Effect.Effect<unknown, unknown>;
      expect(fakes.triggered[0]).toMatchObject({ options: { model: { provider: "openai", modelId: "gpt-test", chatGPTSessionId: "plan" } } });
      expect(JSON.stringify(fakes.triggered)).not.toContain("secret-");
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  }));

  it.effect("runs the provider's default model when the saved one is not in the model list", () => Effect.gen(function* () {
    yield* withAnthropicKey;
    fakes.machine = Effect.succeed(machine);
    vi.spyOn(answers, "threads:get").mockReturnValue({ ...thread, agentModel: "sonnet", agentReasoningEffort: "high" });
    yield* startTurn;
    expect(fakes.triggered[0]).toMatchObject({ options: { model: { provider: "anthropic", modelId: "claude-sonnet-5" } } });
  }));

  it.effect("refuses the turn when the loaded model list has no model for the provider, instead of sending a stale name", () => Effect.gen(function* () {
    yield* saveHarnessKey("user-1", "openai", "sk-test-1234").pipe(Effect.provide(fakeWorkOSLayer));
    fakes.machine = Effect.succeed(machine);
    vi.spyOn(answers, "threads:get").mockReturnValue({ ...thread, agentProvider: "openai", agentModel: "gpt-retired" });
    expect(yield* Effect.flip(startTurn)).toMatchObject({ code: "MODEL_CATALOG_UNAVAILABLE" });
    expect(fakes.triggered).toEqual([]);
  }));

  it.effect("runs the saved model by its own name when the model list cannot be loaded", () => Effect.gen(function* () {
    yield* withAnthropicKey;
    fakes.machine = Effect.succeed(machine);
    fakes.catalogDown = true;
    yield* startTurn;
    expect(fakes.triggered[0]).toMatchObject({ options: { model: { provider: "anthropic", modelId: "claude-opus-5-5" } } });
  }));
});
