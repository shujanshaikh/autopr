import { getAgentModelOptions, parseHarnessCatalog } from "@autopr/backend/convex/lib/agentModels";
import { describe, expect, it } from "vite-plus/test";
import { resolveAgentDefaults } from "./agentDefaults";

const model = (id: string, credential: string, supported: string[], effort?: string) => ({
  id,
  label: id.toUpperCase(),
  credentialIds: [credential],
  reasoningEffort: { supported, default: effort },
});

const options = getAgentModelOptions(parseHarnessCatalog({
  "claude-code": {
    default: "sonnet",
    models: [
      model("sonnet", "anthropic-api-key", ["low", "medium", "high", "max"], "medium"),
      model("opus", "anthropic-api-key", ["low", "high", "max"], "high"),
    ],
  },
  codex: {
    default: "gpt-5.5",
    models: [model("gpt-5.5", "openai-api-key", ["low", "medium", "high"], "low")],
  },
}));

describe("mobile agent defaults", () => {
  it("inherits the saved model and reasoning", () => {
    expect(resolveAgentDefaults({
      savedModel: { provider: "claude-code", modelId: "opus", reasoningEffort: "max" },
      options,
    })).toMatchObject({
      provider: "claude-code",
      model: "opus",
      modelKey: "claude-code:opus",
      modelLabel: "OPUS",
      reasoningOptions: ["low", "high", "max"],
      reasoningEffort: "max",
    });
  });

  it("maps a legacy Codex model and effort onto the Codex harness", () => {
    expect(resolveAgentDefaults({
      savedModel: { provider: "openai-codex", modelId: "gpt-5.5", reasoningEffort: "high" },
      options,
    })).toMatchObject({ provider: "codex", model: "gpt-5.5", reasoningEffort: "high" });
    expect(resolveAgentDefaults({
      savedModel: { provider: "claude-code", modelId: "opus", reasoningEffort: "ultra" },
      options,
    }).reasoningEffort).toBe("max");
  });

  it("falls back to the default model when the saved harness is gone", () => {
    expect(resolveAgentDefaults({
      savedModel: { provider: "xai", modelId: "grok-4.3", reasoningEffort: "high" },
      options,
    })).toMatchObject({ provider: "claude-code", model: "sonnet", reasoningEffort: "medium" });
  });

  it("uses the chosen model's default reasoning instead of the saved effort", () => {
    expect(resolveAgentDefaults({
      savedModel: { provider: "claude-code", modelId: "opus", reasoningEffort: "max" },
      modelChoice: "codex:gpt-5.5",
      options,
    })).toMatchObject({ provider: "codex", model: "gpt-5.5", reasoningEffort: "low" });
    expect(resolveAgentDefaults({
      savedModel: { provider: "claude-code", modelId: "opus" },
      modelChoice: "codex:gpt-5.5",
      reasoningChoice: "max",
      options,
    }).reasoningEffort).toBe("low");
  });

  it("selects nothing while no harness has a key", () => {
    expect(resolveAgentDefaults({ savedModel: { provider: "claude-code", modelId: "opus" }, options: [] }))
      .toMatchObject({ provider: undefined, model: undefined, modelLabel: "Auto model", reasoningOptions: [] });
  });
});
