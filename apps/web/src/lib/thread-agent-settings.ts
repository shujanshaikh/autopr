import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { replaceLegacyUltra } from "@autopr/backend/convex/lib/codexModels";
import type { AgentProvider, ProjectSettings } from "@autopr/backend/convex/lib/projectSettings";
import type { AgentChatClientInput } from "./trigger-agent-contract";

export function resolveThreadModelRequest(
  thread: Pick<Doc<"threads">, "agentProvider" | "agentModel" | "agentReasoningEffort">,
  requested: AgentChatClientInput,
) {
  const changedModel = (requested.provider !== undefined && requested.provider !== thread.agentProvider)
    || (requested.model !== undefined && requested.model !== thread.agentModel);
  return {
    provider: requested.provider ?? thread.agentProvider,
    model: requested.model ?? (changedModel ? undefined : thread.agentModel),
    reasoningEffort: requested.reasoningEffort ?? (changedModel ? undefined : replaceLegacyUltra(thread.agentReasoningEffort)),
  };
}

export function resolvePlanningModelRequests(
  thread: Pick<Doc<"threads">, "agentSettings">,
  building: { provider: string; modelId: string; reasoningEffort?: string },
  recommended?: { provider: AgentProvider; modelId: string },
) {
  const configured = thread.agentSettings?.planningModel;
  const recommendedPlanning = configured?.provider === recommended?.provider && configured?.modelId === recommended?.modelId
    ? configured
    : recommended;
  const candidates: Array<ProjectSettings["planningModel"]> = [
    thread.agentSettings?.autoPlanningModel ? recommendedPlanning : undefined,
    configured,
  ];
  const planned: Array<NonNullable<ProjectSettings["planningModel"]>> = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const planning = { ...candidate, reasoningEffort: replaceLegacyUltra(candidate.reasoningEffort) };
    const sameAsBuilding = planning.provider === building.provider
      && planning.modelId === building.modelId
      && (planning.reasoningEffort ?? building.reasoningEffort) === building.reasoningEffort;
    if (sameAsBuilding) break;
    if (!planned.some((model) => model.provider === planning.provider && model.modelId === planning.modelId)) planned.push(planning);
  }
  return planned.map((planning) => ({ provider: planning.provider, model: planning.modelId, reasoningEffort: planning.reasoningEffort }));
}
