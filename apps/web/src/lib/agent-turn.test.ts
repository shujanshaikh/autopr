import { it } from "@effect/vitest";
import { jsonSchema, tool } from "ai";
import { Effect } from "effect";
import { beforeEach, describe, expect, vi } from "vite-plus/test";

import type { SandboxSubAgentOptions } from "@autopr/agent";

const mocks = vi.hoisted(() => ({ makeSandboxTools: vi.fn(), makeAgentRun: vi.fn() }));

vi.mock("@autopr/agent", async (original) => ({
  ...await original<typeof import("@autopr/agent")>(),
  makeSandboxTools: mocks.makeSandboxTools,
  makeAgentRun: mocks.makeAgentRun,
}));

vi.mock("#/lib/agent-auth-runtime-server", () => ({
  createAgentResponsesModel: () => Effect.succeed({}),
  agentProviderOptions: () => ({}),
  agentSystemPrompt: (_model: unknown, instructions: string) => instructions,
}));

import { SubAgentError } from "@autopr/agent";

import { makeAgentTurn, makeAgentTurnTools, type AgentTurnContext } from "./agent-turn";

const context: AgentTurnContext = {
  projectId: "project-1",
  threadId: "thread-1",
  sandboxCacheKey: "project-1:thread:thread-1",
  sandboxWorkDir: "/home/user/repo",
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
    yield* makeAgentTurnTools({ ...context, subAgentsEnabled: false });
    expect(builtSettings()).toMatchObject({ subAgent: false });
  })));
});

describe("makeAgentTurn", () => {
  const stub = tool({ inputSchema: jsonSchema({ type: "object" }) });
  const sandboxTools = { run: stub, computer: stub };
  const turnTools = { tools: sandboxTools, bindSubAgent: () => Effect.void };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.makeAgentRun.mockReturnValue(Effect.succeed({ instructions: "", setupContext: "", skills: [] }));
  });

  const turnFor = (prompt: string, overrides: Partial<AgentTurnContext> = {}) => withMockedSandbox(Effect.scoped(makeAgentTurn({
    context: { ...context, demoEnabled: false, ...overrides },
    turnTools,
    transport: "task",
    messages: [{ role: "user", content: prompt }],
    signal: new AbortController().signal,
    onSandboxReady: Effect.void,
  })));
  const prompted = () => mocks.makeAgentRun.mock.calls.at(-1)?.[2].appendSystemPrompt;

  it.effect("keeps the computer away unless the user mentions it", () => Effect.gen(function* () {
    const turn = yield* turnFor("Fix the login button");
    expect(Object.keys(turn.options.tools)).toEqual(["run"]);
    expect(mocks.makeAgentRun.mock.calls.at(-1)?.[1]).toEqual(["run"]);
    expect(prompted()).toContain("Computer use is off for this turn");
  }));

  it.effect("offers the computer when the user mentions computer use", () => Effect.gen(function* () {
    const turn = yield* turnFor("Fix the login button, then use computer use to test it");
    expect(Object.keys(turn.options.tools)).toEqual(["run", "computer"]);
    expect(prompted()).toContain("Use the computer tool only if that message asks you to use it");
  }));

  it.effect("hands over the computer for a demo recording", () => Effect.gen(function* () {
    const turn = yield* turnFor("Fix the login button", { demoEnabled: true });
    expect(Object.keys(turn.options.tools)).toEqual(["run", "computer"]);
    expect(prompted()).toContain("Demo mode is enabled");
  }));
});
