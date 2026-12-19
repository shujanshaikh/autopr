import { vi } from "vite-plus/test";

const fakes = vi.hoisted(() => ({
  machine: undefined as unknown,
  triggered: [] as unknown[],
  catalogDown: false,
}));

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("@trigger.dev/sdk", () => ({
  idempotencyKeys: { create: vi.fn(async (parts: string[]) => parts.join(":")) },
  tasks: { trigger: vi.fn(async (_id: string, payload: unknown) => {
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
  return { modelCatalog: Effect.suspend(() => fakes.catalogDown ? Effect.fail(new Error("catalog down")) : Effect.succeed(catalog)) };
});
vi.mock("#/lib/pull-request-ci-server", async () => {
  const { Effect } = await import("effect");
  return { loadThreadPullRequestCiContext: () => Effect.succeed(undefined) };
});
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { DEFAULT_USER_PREFERENCES } from "@autopr/backend/convex/lib/userPreferences";
import { describe, expect, it } from "@effect/vitest";
import { getFunctionName, type FunctionReference } from "convex/server";
import { ConvexError } from "convex/values";
import { Cause, Effect, Exit, Layer, Option, Redacted } from "effect";
import { beforeEach } from "vite-plus/test";

import { startThreadAgentTurn } from "./agent-turn-start-server";
import { ConvexCallError, ConvexServer } from "./convex-server";
import { saveHarnessKey, updateChatGPT } from "./harness-keys-server";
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
  "imageUploads:getUrls": () => [{ key: "uploads/bug.png", url: "https://r2.test/bug.png" }],
};

const convex = (() => {
  const call = (ref: FunctionReference<"query" | "mutation" | "action">, args: Record<string, unknown>) => Effect.suspend(() => {
    const answer = answers[getFunctionName(ref)];
    if (!answer) return Effect.die(new Error(`Unexpected Convex call ${getFunctionName(ref)}`));
    return Effect.try({ try: () => answer(args), catch: (cause) => ConvexCallError.fromCause(cause) });
  });
  return { query: call, mutation: call, action: call } as never;
})();

const auth = { user: { id: "user-1" }, accessToken: Redacted.make("token"), sessionId: "s" };
const services = Layer.mergeAll(fakeWorkOSLayer, WorkOSSession.layerTest(Option.some(auth as never)));

const startTurn = startThreadAgentTurn({ projectId: "project-1", threadId: "thread-1" }, { message }).pipe(
  Effect.provideService(ConvexServer, convex),
  Effect.provide(services),
);

beforeEach(() => {
  fakes.triggered.length = 0;
  fakes.catalogDown = false;
  resetFakeVault();
});

const withAnthropicKey = saveHarnessKey("user-1", "anthropic", "sk-ant-test-1234").pipe(Effect.provide(fakeWorkOSLayer));

describe("startThreadAgentTurn", () => {
  it.live("waits for the original run when a duplicate reaches dispatch first", () => Effect.gen(function* () {
    yield* withAnthropicKey;
    fakes.machine = Effect.succeed(machine);
    const assistantMessageId = "assistant-1";
    const turn = vi.spyOn(answers, "messages:createTurn").mockImplementation(() => {
      throw new ConvexError({ code: "AGENT_TURN_EXISTS", assistantMessageId });
    });
    const get = vi.spyOn(answers, "threads:get")
      .mockReturnValueOnce(thread)
      .mockReturnValueOnce({ ...thread, run: { status: "queued", assistantMessageId, expiresAt: Date.now() + 60_000 } })
      .mockReturnValue({ ...thread, run: { status: "running", assistantMessageId, runId: "original" } });
    try {
      expect(yield* (startTurn as Effect.Effect<unknown, unknown>)).toEqual({ assistantMessageId, runId: "original" });
      expect(fakes.triggered).toEqual([]);
    } finally {
      turn.mockRestore();
      get.mockRestore();
    }
  }));

  it.effect("asks for an API key before it prepares a machine when the user has none", () => Effect.gen(function* () {
    fakes.machine = Effect.die(new Error("prepared a machine without a key"));
    const exit = yield* Effect.exit(startTurn as Effect.Effect<unknown, unknown>);
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({ code: "HARNESS_KEY_MISSING" });
  }));

  it.effect("asks for the selected model's provider key even when the user has the other one", () => Effect.gen(function* () {
    yield* saveHarnessKey("user-1", "openai", "sk-test-1234").pipe(Effect.provide(fakeWorkOSLayer));
    fakes.machine = Effect.die(new Error("prepared a machine without a key"));
    const exit = yield* Effect.exit(startTurn as Effect.Effect<unknown, unknown>);
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({ code: "HARNESS_KEY_MISSING", message: expect.stringContaining("Anthropic") });
  }));

  it.effect("sends the worker the new message, its files and the model, and never the key", () => Effect.gen(function* () {
    yield* withAnthropicKey;
    fakes.machine = Effect.succeed(machine);
    expect(yield* (startTurn as Effect.Effect<unknown, unknown>)).toMatchObject({ runId: "run-1" });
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
    const saved = answers["threads:get"]!;
    answers["threads:get"] = () => ({ ...thread, agentModel: "sonnet", agentReasoningEffort: "high" });
    yield* (startTurn as Effect.Effect<unknown, unknown>);
    answers["threads:get"] = saved;
    expect(fakes.triggered[0]).toMatchObject({ options: { model: { provider: "anthropic", modelId: "claude-sonnet-5" } } });
  }));

  it.effect("refuses the turn when the loaded model list has no model for the provider, instead of sending a stale name", () => Effect.gen(function* () {
    yield* saveHarnessKey("user-1", "openai", "sk-test-1234").pipe(Effect.provide(fakeWorkOSLayer));
    fakes.machine = Effect.succeed(machine);
    const saved = answers["threads:get"]!;
    answers["threads:get"] = () => ({ ...thread, agentProvider: "openai", agentModel: "gpt-retired" });
    const exit = yield* Effect.exit(startTurn as Effect.Effect<unknown, unknown>);
    answers["threads:get"] = saved;
    expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toMatchObject({ code: "MODEL_CATALOG_UNAVAILABLE" });
    expect(fakes.triggered).toEqual([]);
  }));

  it.effect("runs the saved model by its own name when the model list cannot be loaded", () => Effect.gen(function* () {
    yield* withAnthropicKey;
    fakes.machine = Effect.succeed(machine);
    fakes.catalogDown = true;
    yield* (startTurn as Effect.Effect<unknown, unknown>);
    expect(fakes.triggered[0]).toMatchObject({ options: { model: { provider: "anthropic", modelId: "claude-opus-5-5" } } });
  }));
});
