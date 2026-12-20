import { vi } from "vite-plus/test";

const fakes = vi.hoisted(() => ({ convex: undefined as unknown }));

vi.mock("@tanstack/react-start/server-only", () => ({}));
vi.mock("#/lib/server-runtime", async () => {
  const { Effect } = await import("effect");
  return { ServerRuntime: { runPromise: (effect: never, options?: { signal?: AbortSignal }) => Effect.runPromise(effect, options) } };
});
vi.mock("#/lib/autopilot-server", async () => {
  const { Effect } = await import("effect");
  const { ConvexServer } = await import("#/lib/convex-server");
  const { fakeWorkOSLayer } = await import("#/lib/workos-vault-store.fake");
  return {
    asOwner: () => (effect: never) => Effect.provideService(effect, ConvexServer, fakes.convex as never).pipe(Effect.provide(fakeWorkOSLayer)),
  };
});
vi.mock("#/lib/agent-turn-start-server", () => ({ startThreadAgentTurn: vi.fn() }));
vi.mock("#/lib/subagent-trigger", () => ({ triggerSubagentWake: vi.fn() }));
vi.mock("#/lib/thread-work-server", () => ({ stopThreadTurn: vi.fn(), readThreadDiff: vi.fn(), shipThreadPullRequest: vi.fn() }));
vi.mock("#/lib/harness-catalog-server", async () => {
  const { Effect } = await import("effect");
  const { parseModelCatalog } = await import("@autopr/backend/convex/lib/agentModels");
  return {
    modelCatalog: Effect.succeed(parseModelCatalog({
      "claude-code": { models: [{ id: "claude-opus-5-5", label: "Opus 5.5", credentialIds: ["anthropic-api-key"] }] },
      codex: { models: [{ id: "gpt-5.5", label: "GPT-5.5", credentialIds: ["openai-api-key"] }] },
    })),
  };
});

import { describe, expect, it } from "@effect/vitest";
import { getFunctionName, type FunctionReference } from "convex/server";
import { Effect } from "effect";
import { beforeEach } from "vite-plus/test";

import { saveHarnessKey } from "./harness-keys-server";
import { makeSubagentPort } from "./subagent-server";
import { fakeWorkOSLayer, resetFakeVault } from "./workos-vault-store.fake";

const drafts: Record<string, unknown>[] = [];
const port = makeSubagentPort({ authorId: "owner" }, { projectId: "project-1", threadId: "parent-1", modelId: "claude-opus-5-5" });
const connect = (provider: "anthropic" | "openai", key: string) => saveHarnessKey("owner", provider, key).pipe(Effect.provide(fakeWorkOSLayer));

beforeEach(() => {
  resetFakeVault();
  drafts.length = 0;
  const call = (ref: FunctionReference<"query" | "mutation" | "action">, args: Record<string, unknown>) => Effect.sync(() => {
    if (getFunctionName(ref) !== "subagents:draft") throw new Error(`Unexpected Convex call ${getFunctionName(ref)}`);
    drafts.push(args);
    return { threadId: "child-1", path: "1" };
  });
  fakes.convex = { query: call, mutation: call, action: call };
});

describe("makeSubagentPort", () => {
  it.effect("drafts a subagent on another model the user connected", () => Effect.gen(function* () {
    yield* connect("anthropic", "sk-ant-test-1234");
    yield* connect("openai", "sk-test-1234");

    expect(yield* port.draft({ title: "Second opinion", prompt: "Review the diff.", model: "GPT-5.5" }))
      .toBe("Drafted Subagent 1 \"Second opinion\" on model gpt-5.5. It does nothing until you start it with subagent_start.");
    expect(drafts).toEqual([{
      parentThreadId: "parent-1", title: "Second opinion", prompt: "Review the diff.", agentProvider: "openai", agentModel: "gpt-5.5",
    }]);
  }));

  it.effect("keeps the parent's model when the draft names none", () => Effect.gen(function* () {
    yield* connect("anthropic", "sk-ant-test-1234");

    expect(yield* port.draft({ title: "Explore", prompt: "Map the callers." })).toContain("Drafted Subagent 1 \"Explore\". ");
    expect(drafts).toEqual([{ parentThreadId: "parent-1", title: "Explore", prompt: "Map the callers." }]);
  }));

  it.effect("drafts nothing on a model the user has not connected, and tells the agent what is connected", () => Effect.gen(function* () {
    yield* connect("anthropic", "sk-ant-test-1234");
    const refused = yield* Effect.flip(port.draft({ title: "Second opinion", prompt: "Review the diff.", model: "gpt-5.5" }));

    expect(refused.message).toContain("\"gpt-5.5\" is not a model the user has connected");
    expect(refused.message).toContain("- claude-opus-5-5 | Opus 5.5 | Anthropic");
    expect(refused.message).toContain("OpenAI is not connected.");
    expect(drafts).toEqual([]);
  }));

  it.effect("lists the connected models and marks the one the agent runs on", () => Effect.gen(function* () {
    yield* connect("anthropic", "sk-ant-test-1234");
    yield* connect("openai", "sk-test-1234");

    expect(yield* port.models({})).toBe([
      "Connected models:",
      "- claude-opus-5-5 | Opus 5.5 | Anthropic | your model",
      "- gpt-5.5 | GPT-5.5 | OpenAI",
      "- gpt-6.1-terra | GPT-6.1 Terra | OpenAI",
      "",
      "Pass an ID as model in subagent_draft. Leave model out to run a subagent on your own model.",
    ].join("\n"));
  }));
});
