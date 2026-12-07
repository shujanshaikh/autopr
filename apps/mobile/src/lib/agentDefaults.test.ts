import { getAgentModelOptions, parseModelCatalog } from "@autopr/backend/convex/lib/agentModels";
import { describe, expect, it } from "vite-plus/test";
import { resolveAgentDefaults } from "./agentDefaults";

const model = (id: string, credential: string, supported: string[], effort?: string) => ({
  id,
  ...(credential === "anthropic-api-key" ? { sdkId: `claude-${id}` } : {}),
  label: id.toUpperCase(),
  credentialIds: [credential],
  reasoningEffort: { supported, default: effort },
});

const options = getAgentModelOptions(parseModelCatalog({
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
  it("maps models saved under the ChatGPT login, Codex or Claude Code onto their provider", () => {
    expect(resolveAgentDefaults({
      savedModel: { provider: "openai-codex", modelId: "gpt-5.5", reasoningEffort: "high" },
      options,
    })).toMatchObject({ provider: "openai", model: "gpt-5.5", reasoningEffort: "high" });
    expect(resolveAgentDefaults({
      savedModel: { provider: "codex", modelId: "gpt-5.5" },
      options,
    })).toMatchObject({ provider: "openai", model: "gpt-5.5" });
    expect(resolveAgentDefaults({
      savedModel: { provider: "claude-code", modelId: "opus", reasoningEffort: "ultra" },
      options,
    }).reasoningEffort).toBe("max");
  });

  it("falls back to the default model when the saved provider is gone", () => {
    expect(resolveAgentDefaults({
      savedModel: { provider: "xai", modelId: "grok-4.3", reasoningEffort: "high" },
      options,
    })).toMatchObject({ provider: "anthropic", model: "sonnet", reasoningEffort: "medium" });
  });

  it("uses the chosen model's default reasoning instead of the saved effort", () => {
    expect(resolveAgentDefaults({
      savedModel: { provider: "anthropic", modelId: "opus", reasoningEffort: "max" },
      modelChoice: "openai:gpt-5.5",
      options,
    })).toMatchObject({ provider: "openai", model: "gpt-5.5", reasoningEffort: "low" });
    expect(resolveAgentDefaults({
      savedModel: { provider: "anthropic", modelId: "opus" },
      modelChoice: "openai:gpt-5.5",
      reasoningChoice: "max",
      options,
    }).reasoningEffort).toBe("low");
  });
});
