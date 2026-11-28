import { describe, expect, it } from "vite-plus/test";

import { resolvePlanningModelRequests, resolveThreadModelRequest } from "./thread-agent-settings";

describe("per-turn model selection", () => {
  const thread = { agentProvider: "openai-codex", agentModel: "gpt-5.6-sol", agentReasoningEffort: "ultra" } as const;

  it("uses persisted defaults when API callers omit their model", () => {
    expect(resolveThreadModelRequest(thread, {})).toEqual({ provider: "openai-codex", model: "gpt-5.6-sol", reasoningEffort: "max" });
  });

  it("keeps explicit overrides and drops incompatible inherited reasoning", () => {
    expect(resolveThreadModelRequest(thread, { provider: "xai", model: "grok-4.3" })).toEqual({ provider: "xai", model: "grok-4.3", reasoningEffort: undefined });
    expect(resolveThreadModelRequest(thread, { reasoningEffort: "low" }).reasoningEffort).toBe("low");
  });
});

describe("planning model selection", () => {
  const building = { provider: "openai-codex", modelId: "gpt-5.6-sol", reasoningEffort: "high" } as const;
  const settings = { workspaceMode: "checkout", computerUseEnabled: true, subAgentsEnabled: true, demoEnabled: false } as const;
  const recommended = { provider: "xai", modelId: "grok-4.3" } as const;
  const configured = { provider: "openai-codex", modelId: "gpt-5.4-mini" } as const;

  it("plans with the building model unless the thread chose a different planning model", () => {
    expect(resolvePlanningModelRequests({ agentSettings: undefined }, building)).toEqual([]);
    expect(resolvePlanningModelRequests({ agentSettings: settings }, building, recommended)).toEqual([]);
    expect(resolvePlanningModelRequests({
      agentSettings: { ...settings, planningModel: { provider: "openai-codex", modelId: "gpt-5.6-sol" } },
    }, building)).toEqual([]);
    expect(resolvePlanningModelRequests({
      agentSettings: { ...settings, planningModel: { provider: "openai-codex", modelId: "gpt-5.6-sol", reasoningEffort: "ultra" } },
    }, { ...building, reasoningEffort: "max" })).toEqual([]);
  });

  it("requests the planning model when provider, model, or effort differ", () => {
    expect(resolvePlanningModelRequests({
      agentSettings: { ...settings, planningModel: { provider: "xai", modelId: "grok-4.3" } },
    }, building)).toEqual([{ provider: "xai", model: "grok-4.3", reasoningEffort: undefined }]);
    expect(resolvePlanningModelRequests({
      agentSettings: { ...settings, planningModel: { provider: "openai-codex", modelId: "gpt-5.6-sol", reasoningEffort: "xhigh" } },
    }, building)).toEqual([{ provider: "openai-codex", model: "gpt-5.6-sol", reasoningEffort: "xhigh" }]);
  });

  it("tries the Auto recommendation, then the configured planning model", () => {
    const auto = { ...settings, autoPlanningModel: true, planningModel: configured };
    expect(resolvePlanningModelRequests({ agentSettings: auto }, building, recommended)).toEqual([
      { provider: "xai", model: "grok-4.3", reasoningEffort: undefined },
      { provider: "openai-codex", model: "gpt-5.4-mini", reasoningEffort: undefined },
    ]);
    expect(resolvePlanningModelRequests({ agentSettings: auto }, building, undefined)).toEqual([
      { provider: "openai-codex", model: "gpt-5.4-mini", reasoningEffort: undefined },
    ]);
    expect(resolvePlanningModelRequests({ agentSettings: auto }, building, { provider: "openai-codex", modelId: "gpt-5.6-sol" })).toEqual([]);
  });

  it("keeps the configured planning effort when Auto recommends the configured planning model", () => {
    const auto = { ...settings, autoPlanningModel: true, planningModel: { ...configured, reasoningEffort: "low" as const } };
    expect(resolvePlanningModelRequests({ agentSettings: auto }, building, configured)).toEqual([
      { provider: "openai-codex", model: "gpt-5.4-mini", reasoningEffort: "low" },
    ]);
  });
});
