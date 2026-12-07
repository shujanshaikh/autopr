import { describe, expect, it } from "vite-plus/test";

import { resolveThreadModelRequest } from "./thread-agent-settings";

describe("per-turn model selection", () => {
  const thread = { agentProvider: "anthropic", agentModel: "opus-5-5", agentReasoningEffort: "ultra" } as const;

  it("keeps explicit overrides and drops incompatible inherited reasoning", () => {
    expect(resolveThreadModelRequest(thread, { provider: "openai", model: "gpt-5.6-terra" })).toEqual({ provider: "openai", model: "gpt-5.6-terra", reasoningEffort: undefined });
    expect(resolveThreadModelRequest(thread, { reasoningEffort: "low" }).reasoningEffort).toBe("low");
  });

  it("maps threads saved on Claude Code, Codex or the ChatGPT login to their provider and drops a retired Grok model", () => {
    expect(resolveThreadModelRequest({ agentProvider: "claude-code", agentModel: "sonnet" }, {})).toMatchObject({ provider: "anthropic", model: "sonnet" });
    expect(resolveThreadModelRequest({ agentProvider: "codex", agentModel: "gpt-5.5" }, {})).toMatchObject({ provider: "openai", model: "gpt-5.5" });
    expect(resolveThreadModelRequest({ agentProvider: "openai-codex", agentModel: "gpt-5.5" }, {})).toMatchObject({ provider: "openai", model: "gpt-5.5" });
    expect(resolveThreadModelRequest({ agentProvider: "xai", agentModel: "grok-4" }, {})).toMatchObject({ provider: undefined, model: undefined });
  });
});
