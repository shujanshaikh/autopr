import { describe, expect, it } from "vite-plus/test";

import { resolvePlanningModelRequest, resolveThreadModelRequest } from "./thread-agent-settings";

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

describe("planning model selection", () => {
  const building = { provider: "openai-codex", modelId: "gpt-5.6-sol", reasoningEffort: "high" } as const;
  const settings = { workspaceMode: "checkout", computerUseEnabled: true, subAgentsEnabled: true, demoEnabled: false } as const;

  it("plans with the building model unless the thread chose a different planning model", () => {
    expect(resolvePlanningModelRequest({ agentSettings: undefined }, building)).toBeUndefined();
    expect(resolvePlanningModelRequest({ agentSettings: settings }, building)).toBeUndefined();
    expect(resolvePlanningModelRequest({
      agentSettings: { ...settings, planningModel: { provider: "openai-codex", modelId: "gpt-5.6-sol" } },
    }, building)).toBeUndefined();
  });

  it("requests the planning model when provider, model, or effort differ", () => {
    expect(resolvePlanningModelRequest({
      agentSettings: { ...settings, planningModel: { provider: "xai", modelId: "grok-4.3" } },
    }, building)).toEqual({ provider: "xai", model: "grok-4.3", reasoningEffort: undefined });
    expect(resolvePlanningModelRequest({
      agentSettings: { ...settings, planningModel: { provider: "openai-codex", modelId: "gpt-5.6-sol", reasoningEffort: "xhigh" } },
    }, building)).toEqual({ provider: "openai-codex", model: "gpt-5.6-sol", reasoningEffort: "xhigh" });
  });

  it("plans with the best-scoring model when Auto is on, else the configured planning model", () => {
    const recommended = { provider: "xai", modelId: "grok-4.3" } as const;
    const configured = { provider: "openai-codex", modelId: "gpt-5.4-mini" } as const;
    expect(resolvePlanningModelRequest({
      agentSettings: { ...settings, autoPlanningModel: true, planningModel: configured },
    }, building, recommended)).toEqual({ provider: "xai", model: "grok-4.3", reasoningEffort: undefined });
    expect(resolvePlanningModelRequest({
      agentSettings: { ...settings, autoPlanningModel: true, planningModel: configured },
    }, building, undefined)).toEqual({ provider: "openai-codex", model: "gpt-5.4-mini", reasoningEffort: undefined });
    expect(resolvePlanningModelRequest({ agentSettings: settings }, building, recommended)).toBeUndefined();
  });
});
