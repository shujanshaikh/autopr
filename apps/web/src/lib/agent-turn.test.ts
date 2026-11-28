import { it } from "@effect/vitest";
import { jsonSchema, tool, type ToolSet } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { Effect, Option } from "effect";
import { beforeEach, describe, expect, vi } from "vite-plus/test";

import type { SandboxSubAgentOptions } from "@autopr/agent";

const mocks = vi.hoisted(() => ({ makeSandboxTools: vi.fn() }));

vi.mock("@autopr/agent", async (original) => ({
  ...await original<typeof import("@autopr/agent")>(),
  makeSandboxTools: mocks.makeSandboxTools,
}));

import { SubAgentError } from "@autopr/agent";

import { makeAgentTurnTools, runPlanner, type AgentTurnContext } from "./agent-turn";

const context: AgentTurnContext = {
  projectId: "project-1",
  threadId: "thread-1",
  sandboxCacheKey: "project-1:thread:thread-1",
  sandboxProvider: "daytona",
  sandboxWorkDir: "/home/daytona/repo",
  demoEnabled: true,
  model: {
    provider: "openai-codex",
    modelId: "gpt-5.5",
    reasoningEffort: "high",
    credentialsGrantId: "grant-1",
    credentialsGrantContext: { userId: "user-1", taskId: "autopr-agent", contextId: "thread-1" },
  },
};

function builtSettings(): { computer?: unknown; subAgent?: false | SandboxSubAgentOptions } {
  return mocks.makeSandboxTools.mock.calls.at(-1)?.[1];
}

const withMockedSandbox = <A, E, R>(effect: Effect.Effect<A, E, R>) => effect as Effect.Effect<A, E>;

describe("makeAgentTurnTools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.makeSandboxTools.mockReturnValue(Effect.succeed({}));
  });

  it.effect("refuses sub-agent calls until the turn binds a runner", () => withMockedSandbox(Effect.gen(function* () {
    const turnTools = yield* makeAgentTurnTools(context);
    const subAgent = builtSettings().subAgent;
    if (!subAgent) throw new Error("expected a sub-agent tool");
    const task = { description: "Inspect parser", prompt: "Inspect parser.ts", access: "read" as const };

    expect(yield* Effect.flip(subAgent.run(task, {}))).toBeInstanceOf(SubAgentError);

    yield* turnTools.bindSubAgent(() => Effect.succeed({ output: "done", stepCount: 1 }));
    expect(yield* subAgent.run(task, {})).toEqual({ output: "done", stepCount: 1 });
  })));

  it.effect("allows recording only in demo mode", () => withMockedSandbox(Effect.gen(function* () {
    yield* makeAgentTurnTools(context);
    expect(builtSettings().computer).toEqual({ recordingEnabled: true });

    yield* makeAgentTurnTools({ ...context, demoEnabled: false });
    expect(builtSettings().computer).toEqual({ recordingEnabled: false });
  })));

  it.effect("leaves out tools the thread disables", () => withMockedSandbox(Effect.gen(function* () {
    yield* makeAgentTurnTools({ ...context, computerUseEnabled: false, subAgentsEnabled: false });
    expect(builtSettings()).toMatchObject({ computer: false, subAgent: false });
  })));
});

describe("runPlanner", () => {
  const sandboxTool = tool({ inputSchema: jsonSchema<Record<string, never>>({ type: "object" }), execute: async () => "ok" });
  const sandboxTools: ToolSet = { run: sandboxTool, read_file: sandboxTool, write_file: sandboxTool, edit_file: sandboxTool };
  const usage = {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 1, text: 1, reasoning: 0 },
  };

  function plannerModel(submission: unknown) {
    return new MockLanguageModelV3({
      doStream: async () => {
        if (submission instanceof Error) throw submission;
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "stream-start" as const, warnings: [] },
              { type: "tool-call" as const, toolCallId: "call-1", toolName: "submit_plan", input: JSON.stringify(submission) },
              { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: "tool_calls" }, usage },
            ],
          }),
        };
      },
    });
  }

  const plan = (model: MockLanguageModelV3, onUsageStep = vi.fn()) => runPlanner({
    sandboxProvider: "daytona",
    sandboxTools,
    messages: [{ role: "user", content: "Add retries to the fetch client" }],
    model,
    selectedModel: context.model,
    onUsageStep,
  });

  it.effect("plans with read-only tools and returns the submitted spec", () => Effect.gen(function* () {
    const model = plannerModel({ needed: true, goal: "Retry fetches", steps: ["Wrap fetch"], checks: ["pnpm test"] });
    const onUsageStep = vi.fn();
    const result = yield* plan(model, onUsageStep);

    expect(Option.getOrThrow(result)).toEqual({ goal: "Retry fetches", assumptions: [], files: [], steps: ["Wrap fetch"], checks: ["pnpm test"] });
    expect(model.doStreamCalls).toHaveLength(1);
    expect(model.doStreamCalls[0]?.tools?.map((definition) => definition.name)).toEqual(["run", "read_file", "submit_plan"]);
    expect(onUsageStep).toHaveBeenCalledTimes(1);
  }));

  it.effect("returns no plan when none is needed or the planner fails", () => Effect.gen(function* () {
    expect(yield* plan(plannerModel({ needed: false }))).toEqual(Option.none());
    expect(yield* plan(plannerModel(new Error("rate limited")))).toEqual(Option.none());
  }));
});
