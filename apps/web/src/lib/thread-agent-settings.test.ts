import { describe, expect, it } from "vite-plus/test";

import { resolveThreadModelRequest } from "./thread-agent-settings";

describe("per-turn model selection", () => {
  const thread = { agentProvider: "anthropic", agentModel: "claude-opus-5-5", agentReasoningEffort: "max" } as const;

  it("keeps explicit overrides and drops incompatible inherited reasoning", () => {
    expect(resolveThreadModelRequest(thread, { provider: "openai", model: "gpt-5.6-terra" })).toEqual({ provider: "openai", model: "gpt-5.6-terra", reasoningEffort: undefined });
    expect(resolveThreadModelRequest(thread, { reasoningEffort: "low" }).reasoningEffort).toBe("low");
  });

  it("drops a saved choice that names a provider Autopr does not have", () => {
    expect(resolveThreadModelRequest({ agentProvider: "claude-code", agentModel: "sonnet" }, {}))
      .toMatchObject({ provider: undefined, model: undefined });
  });
});
