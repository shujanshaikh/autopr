import type { SandboxToolsSettings } from "@autopr/agent";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({ createSandboxTools: vi.fn() }));

vi.mock("@autopr/agent", async (original) => ({
  ...await original<typeof import("@autopr/agent")>(),
  createSandboxTools: mocks.createSandboxTools,
}));

import { createAgentTurnTools, type AgentTurnContext } from "./agent-turn";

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

function builtSettings(): SandboxToolsSettings {
  return mocks.createSandboxTools.mock.calls.at(-1)?.[1];
}

describe("createAgentTurnTools", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.createSandboxTools.mockResolvedValue({});
  });

  it("refuses sub-agent calls until the turn binds a runner", async () => {
    const turnTools = await createAgentTurnTools(context);
    const subAgent = builtSettings().subAgent;
    if (!subAgent) throw new Error("expected a sub-agent tool");
    const task = { description: "Inspect parser", prompt: "Inspect parser.ts" };

    await expect(subAgent.run(task)).rejects.toThrow("before the parent agent runtime was ready");

    const run = vi.fn().mockResolvedValue({ output: "done", stepCount: 1 });
    turnTools.bindSubAgent(run);
    await expect(subAgent.run(task)).resolves.toEqual({ output: "done", stepCount: 1 });
  });

  it("allows recording only in demo mode", async () => {
    await createAgentTurnTools(context);
    expect(builtSettings().computer).toEqual({ recordingEnabled: true });

    await createAgentTurnTools({ ...context, demoEnabled: false });
    expect(builtSettings().computer).toEqual({ recordingEnabled: false });
  });

  it("leaves out tools the thread disables", async () => {
    await createAgentTurnTools({ ...context, computerUseEnabled: false, subAgentsEnabled: false });
    expect(builtSettings()).toMatchObject({ computer: false, subAgent: false });
  });
});
