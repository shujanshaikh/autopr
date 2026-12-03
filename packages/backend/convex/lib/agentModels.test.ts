import { describe, expect, it } from "vite-plus/test";

import {
  agentModelKey,
  getAgentModelOptions,
  parseHarnessCatalog,
  selectAgentModel,
  selectAgentReasoningEffort,
} from "./agentModels";

const catalog = parseHarnessCatalog({
  "claude-code": {
    default: "sonnet",
    utility: "haiku",
    models: [
      { id: "opus-5-5", label: "Opus 5.5", credentialIds: ["claude-subscription", "anthropic-api-key"], reasoningEffort: { supported: ["low", "high", "max"], default: "high" } },
      { id: "sonnet", label: "Sonnet", credentialIds: ["anthropic-api-key"], reasoningEffort: { supported: ["low", "high"], default: "high" } },
      { id: "haiku", label: "Haiku", credentialIds: ["anthropic-api-key"] },
      { id: "us.anthropic.claude-opus-5", label: "Opus 5 (Bedrock)", credentialIds: ["claude-bedrock"] },
    ],
  },
  codex: {
    default: "gpt-5.6-terra",
    models: [
      { id: "gpt-5.6-terra", label: "GPT-5.6 Terra", credentialIds: ["chatgpt-subscription", "openai-api-key"], reasoningEffort: { supported: ["none", "low", "ultra"], default: "none" } },
      { id: "deepseek-flash", label: "DeepSeek", credentialIds: ["deepseek-api-key"] },
    ],
  },
  pi: { models: [{ id: "x", credentialIds: ["anthropic-api-key"] }] },
});

describe("harness model catalog", () => {
  it("keeps only models that run on an Anthropic or OpenAI API key", () => {
    expect(catalog["claude-code"].models.map((model) => model.id)).toEqual(["opus-5-5", "sonnet", "haiku"]);
    expect(catalog.codex.models.map((model) => model.id)).toEqual(["gpt-5.6-terra"]);
    expect(catalog.codex.models[0]?.reasoningEfforts).toEqual(["none", "low"]);
    expect(catalog["claude-code"]).toMatchObject({ defaultModel: "sonnet", utilityModel: "haiku" });
  });

  it("tolerates a malformed catalog", () => {
    expect(parseHarnessCatalog(null)).toEqual({
      "claude-code": { defaultModel: undefined, utilityModel: undefined, models: [] },
      codex: { defaultModel: undefined, utilityModel: undefined, models: [] },
    });
  });

  it("lists models only for the harnesses the user has a key for", () => {
    expect(getAgentModelOptions(catalog, ["codex"]).map((option) => option.key)).toEqual(["codex:gpt-5.6-terra"]);
  });
});

describe("agent model selection", () => {
  const options = getAgentModelOptions(catalog);

  it("keeps an exact choice and otherwise uses the harness default", () => {
    expect(agentModelKey(selectAgentModel(options, { provider: "claude-code", modelId: "opus-5-5" })!)).toBe("claude-code:opus-5-5");
    expect(agentModelKey(selectAgentModel(options, { provider: "claude-code", modelId: "retired" })!)).toBe("claude-code:sonnet");
    expect(agentModelKey(selectAgentModel(options, { provider: "codex" })!)).toBe("codex:gpt-5.6-terra");
    expect(agentModelKey(selectAgentModel(options)!)).toBe("claude-code:sonnet");
    expect(selectAgentModel([], { provider: "codex" })).toBeUndefined();
  });

  it("keeps a supported reasoning effort and otherwise uses the model default", () => {
    const opus = selectAgentModel(options, { provider: "claude-code", modelId: "opus-5-5" });
    expect(selectAgentReasoningEffort(opus, "max")).toBe("max");
    expect(selectAgentReasoningEffort(opus, "medium")).toBe("high");
    expect(selectAgentReasoningEffort(opus, "ultra")).toBe("max");
    expect(selectAgentReasoningEffort(selectAgentModel(options, { provider: "claude-code", modelId: "haiku" }), "high")).toBeUndefined();
  });
});
