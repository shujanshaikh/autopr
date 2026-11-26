import { describe, expect, it } from "vite-plus/test";

import { resolveThreadModelRequest } from "./thread-agent-settings";

describe("per-turn model selection", () => {
  const thread = { agentProvider: "openai-codex", agentModel: "gpt-5.6-sol", agentReasoningEffort: "ultra" } as const;

  it("uses persisted defaults when API callers omit their model", () => {
    expect(resolveThreadModelRequest(thread, {})).toEqual({ provider: "openai-codex", model: "gpt-5.6-sol", reasoningEffort: "ultra" });
  });

  it("keeps explicit overrides and drops incompatible inherited reasoning", () => {
    expect(resolveThreadModelRequest(thread, { provider: "xai", model: "grok-4.3" })).toEqual({ provider: "xai", model: "grok-4.3", reasoningEffort: undefined });
    expect(resolveThreadModelRequest(thread, { reasoningEffort: "low" }).reasoningEffort).toBe("low");
  });
});
