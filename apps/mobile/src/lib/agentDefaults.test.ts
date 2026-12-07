import { getAgentModelOptions, parseModelCatalog } from "@autopr/backend/convex/lib/agentModels";
import { describe, expect, it } from "vite-plus/test";
import { resolveAgentDefaults } from "./agentDefaults";

const model = (id: string, credential: string, supported: string[], effort?: string) => ({
  id,
  label: id.toUpperCase(),
  credentialIds: [credential],
  reasoningEffort: { supported, default: effort },
});

const options = getAgentModelOptions(parseModelCatalog({
  "claude-code": {
    default: "claude-sonnet-5",
    models: [
      model("claude-sonnet-5", "anthropic-api-key", ["low", "medium", "high", "max"], "medium"),
      model("claude-opus-5", "anthropic-api-key", ["low", "high", "max"], "high"),
    ],
  },
  codex: {
    default: "gpt-5.5",
    models: [model("gpt-5.5", "openai-api-key", ["low", "medium", "high"], "low")],
  },
}));

describe("mobile agent defaults", () => {
  it("keeps a saved model and effort the catalog still offers", () => {
    expect(resolveAgentDefaults({
      savedModel: { provider: "openai", modelId: "gpt-5.5", reasoningEffort: "high" },
      options,
    })).toMatchObject({ provider: "openai", model: "gpt-5.5", reasoningEffort: "high" });
  });

  it("falls back to the default model when the saved provider is gone", () => {
    expect(resolveAgentDefaults({
      savedModel: { provider: "claude-code", modelId: "sonnet", reasoningEffort: "high" },
      options,
    })).toMatchObject({ provider: "anthropic", model: "claude-sonnet-5", reasoningEffort: "medium" });
  });

  it("uses the chosen model's default reasoning instead of the saved effort", () => {
    expect(resolveAgentDefaults({
      savedModel: { provider: "anthropic", modelId: "claude-opus-5", reasoningEffort: "max" },
      modelChoice: "openai:gpt-5.5",
      options,
    })).toMatchObject({ provider: "openai", model: "gpt-5.5", reasoningEffort: "low" });
    expect(resolveAgentDefaults({
      savedModel: { provider: "anthropic", modelId: "claude-opus-5" },
      modelChoice: "openai:gpt-5.5",
      reasoningChoice: "max",
      options,
    }).reasoningEffort).toBe("low");
  });
});
