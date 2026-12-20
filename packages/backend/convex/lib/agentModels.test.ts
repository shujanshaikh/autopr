import { describe, expect, it } from "vite-plus/test";

import { catalogModel, parseModelCatalog } from "./agentModels";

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
  it("keeps only models an Anthropic or OpenAI API key can call, under the name each API knows them by", () => {
    expect(catalog.anthropic.models.map((model) => model.id)).toEqual([
      "claude-opus-5-5", "claude-sonnet-5", "claude-haiku-5-5", "claude-haiku-4-5-20251001",
    ]);
    expect(catalog.openai.models.map((model) => model.id)).toEqual(["gpt-5.6-terra", "gpt-6.1-terra"]);
    expect(catalog.openai.models[0]?.reasoningEfforts).toEqual(["none", "low"]);
    expect(catalog.anthropic).toMatchObject({ defaultModel: "claude-sonnet-5", utilityModel: "claude-haiku-4-5-20251001" });
  });

  it("lists GPT-6.1 Terra beside its siblings until the list carries it itself", () => {
    const entry = (id: string, label: string) => ({ id, label, credentialIds: ["openai-api-key"] });
    const labels = (...models: unknown[]) => parseModelCatalog({ codex: { models } }).openai.models.map((model) => model.label);
    const astra = entry("gpt-6.3-astra", "GPT-6.3 Astra");
    const sol = entry("gpt-6.1-sol", "GPT-6.1 Sol");
    expect(labels(astra, sol)).toEqual(["GPT-6.3 Astra", "GPT-6.1 Terra", "GPT-6.1 Sol"]);
    expect(labels(astra, sol, entry("gpt-6.1-terra", "Listed Terra"))).toEqual(["GPT-6.3 Astra", "GPT-6.1 Sol", "Listed Terra"]);
    expect(labels()).toEqual([]);
  });

  it("lists the Gemini models an API key can call, with the default and reasoning levels of Google's own agent", () => {
    const listed = (id: string, credential = "gemini-api-key") => ({
      id: `google:${id}`, sdkId: id, label: id, credentialIds: [credential],
      reasoningEffort: { supported: ["low", "medium", "high"], default: "medium" },
    });
    const { google } = parseModelCatalog({
      pi: {
        default: "claude-sonnet-5",
        models: [
          listed("gemini-4-carbon"), listed("gemini-4-neon"), listed("gemini-4-hydrogen"), listed("gemini-4-argon"), listed("gemini-3.8-flash"),
          { ...listed("google/gemini-4-neon", "openrouter-api-key"), id: "openrouter:google/gemini-4-neon" },
        ],
      },
      antigravity: {
        default: "gemini-4-neon",
        utility: "gemini-3.8-flash",
        models: [
          { id: "gemini-4-neon", reasoningEffort: { supported: ["low", "medium", "high", "xhigh"], default: "high" } },
          { id: "gemini-3.8-flash", reasoningEffort: { supported: ["medium", "high"], default: "medium" } },
          { id: "gemini-3.7-flash" },
        ],
      },
    });
    expect(google).toMatchObject({ defaultModel: "gemini-4-neon", utilityModel: "gemini-3.8-flash" });
    expect(google.models.map((model) => model.id)).toEqual([
      "gemini-4-carbon", "gemini-4-neon", "gemini-helium", "gemini-4-hydrogen", "gemini-3.8-flash",
    ]);
    expect(google.models[1]).toMatchObject({ reasoningEfforts: ["low", "medium", "high", "xhigh"], defaultReasoningEffort: "high" });
    expect(google.models[4]).toMatchObject({ reasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "medium" });
    expect(parseModelCatalog({}).google.models).toEqual([]);
  });

  it("finds a provider's chosen model, or its default when none is chosen", () => {
    expect(catalogModel(catalog, "anthropic", "claude-opus-5-5")?.label).toBe("Opus 5.5");
    expect(catalogModel(catalog, "anthropic", undefined)?.id).toBe("claude-sonnet-5");
    expect(catalogModel(catalog, "openai", "retired-model")).toBeUndefined();
    expect(catalogModel(undefined, "openai", undefined)).toBeUndefined();
  });
});
