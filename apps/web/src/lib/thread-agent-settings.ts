import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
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
    reasoningEffort: requested.reasoningEffort ?? (changedModel ? undefined : thread.agentReasoningEffort),
  };
}

export function resolvePlanningModelRequest(
  thread: Pick<Doc<"threads">, "agentSettings">,
  building: { provider: string; modelId: string; reasoningEffort?: string },
) {
  const planning = thread.agentSettings?.planningModel;
  if (!planning) return undefined;
  const sameAsBuilding = planning.provider === building.provider
    && planning.modelId === building.modelId
    && (planning.reasoningEffort ?? building.reasoningEffort) === building.reasoningEffort;
  return sameAsBuilding
    ? undefined
    : { provider: planning.provider, model: planning.modelId, reasoningEffort: planning.reasoningEffort };
}
