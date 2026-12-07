import { describe, expect, it } from "vite-plus/test";

import { catalogModel, parseModelCatalog, storedModelKey } from "./agentModels";

const catalog = parseModelCatalog({
  "claude-code": {
    default: "sonnet",
    utility: "haiku",
    models: [
      { id: "opus-5-5", sdkId: "claude-opus-5-5", label: "Opus 5.5", credentialIds: ["claude-subscription", "anthropic-api-key"], reasoningEffort: { supported: ["low", "high", "max"], default: "high" } },
      { id: "sonnet", sdkId: "claude-sonnet-5", label: "Sonnet", credentialIds: ["anthropic-api-key"], reasoningEffort: { supported: ["low", "high"], default: "high" } },
      { id: "claude-haiku-5-5", label: "Haiku 5.5", credentialIds: ["anthropic-api-key"] },
      { id: "haiku", sdkId: "claude-haiku-4-5-20251001", label: "Haiku", credentialIds: ["anthropic-api-key"] },
      { id: "opusplan", sdkId: "opusplan", label: "Opus plans, Sonnet executes", credentialIds: ["anthropic-api-key"] },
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

describe("model catalog", () => {
  it("keeps only models an Anthropic or OpenAI API key can call, with the name each API knows them by", () => {
    expect(catalog.anthropic.models.map((model) => [model.id, model.apiId])).toEqual([
      ["opus-5-5", "claude-opus-5-5"],
      ["sonnet", "claude-sonnet-5"],
      ["claude-haiku-5-5", "claude-haiku-5-5"],
      ["haiku", "claude-haiku-4-5-20251001"],
    ]);
    expect(catalog.openai.models.map((model) => [model.id, model.apiId])).toEqual([["gpt-5.6-terra", "gpt-5.6-terra"]]);
    expect(catalog.openai.models[0]?.reasoningEfforts).toEqual(["none", "low"]);
    expect(catalog.anthropic).toMatchObject({ defaultModel: "sonnet", utilityModel: "haiku" });
  });

  it("finds a provider's chosen model, or its default when none is chosen", () => {
    expect(catalogModel(catalog, "anthropic", "opus-5-5")?.apiId).toBe("claude-opus-5-5");
    expect(catalogModel(catalog, "anthropic", undefined)?.id).toBe("sonnet");
    expect(catalogModel(catalog, "openai", "retired-model")).toBeUndefined();
    expect(catalogModel(undefined, "openai", undefined)).toBeUndefined();
  });

  it("reads favorites saved under the Claude Code and Codex names as their provider's models", () => {
    expect(storedModelKey("claude-code:opus-5-5")).toBe("anthropic:opus-5-5");
    expect(storedModelKey("codex:gpt-5.6-terra")).toBe("openai:gpt-5.6-terra");
    expect(storedModelKey("openai:gpt-5.6-terra")).toBe("openai:gpt-5.6-terra");
    expect(storedModelKey("xai:grok-4")).toBe("xai:grok-4");
  });
});
