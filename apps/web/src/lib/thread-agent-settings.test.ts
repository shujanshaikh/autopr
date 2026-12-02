import { describe, expect, it } from "vite-plus/test";

import { resolveThreadModelRequest } from "./thread-agent-settings";

describe("per-turn model selection", () => {
  const thread = { agentProvider: "claude-code", agentModel: "opus-5-5", agentReasoningEffort: "ultra" } as const;

  it("uses persisted defaults when API callers omit their model", () => {
    expect(resolveThreadModelRequest(thread, {})).toEqual({ provider: "claude-code", model: "opus-5-5", reasoningEffort: "max" });
  });

  it("keeps explicit overrides and drops incompatible inherited reasoning", () => {
    expect(resolveThreadModelRequest(thread, { provider: "codex", model: "gpt-5.6-terra" })).toEqual({ provider: "codex", model: "gpt-5.6-terra", reasoningEffort: undefined });
    expect(resolveThreadModelRequest(thread, { reasoningEffort: "low" }).reasoningEffort).toBe("low");
  });

  it("maps a thread saved on the ChatGPT login to Codex and drops a retired Grok model", () => {
    expect(resolveThreadModelRequest({ agentProvider: "openai-codex", agentModel: "gpt-5.5" }, {})).toMatchObject({ provider: "codex", model: "gpt-5.5" });
    expect(resolveThreadModelRequest({ agentProvider: "xai", agentModel: "grok-4" }, {})).toMatchObject({ provider: undefined, model: undefined });
  });
});
