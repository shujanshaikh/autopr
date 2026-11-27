import { it } from "@effect/vitest";
import { Effect } from "effect";
import { beforeEach, describe, expect, vi } from "vite-plus/test";

import type { SubAgentToolOptions } from "@autopr/agent";

const mocks = vi.hoisted(() => ({ makeSandboxTools: vi.fn() }));

vi.mock("@autopr/agent", async (original) => ({
  ...await original<typeof import("@autopr/agent")>(),
  makeSandboxTools: mocks.makeSandboxTools,
}));

import { SubAgentError } from "@autopr/agent";

import { makeAgentTurnTools, type AgentTurnContext } from "./agent-turn";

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

/** The settings the last `makeSandboxTools` call built the tools with. */
function builtSettings(): { computer?: unknown; subAgent?: false | SubAgentToolOptions } {
  return mocks.makeSandboxTools.mock.calls.at(-1)?.[1];
}

/** `makeSandboxTools` is mocked, so nothing reads the sandbox services it requires. */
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
    const task = { description: "Inspect parser", prompt: "Inspect parser.ts" };

    expect(yield* Effect.flip(subAgent.run(task))).toBeInstanceOf(SubAgentError);

    yield* turnTools.bindSubAgent(() => Effect.succeed({ output: "done", stepCount: 1 }));
    expect(yield* subAgent.run(task)).toEqual({ output: "done", stepCount: 1 });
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
