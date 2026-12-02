import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { storedAgentProvider, storedReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";

import type { AgentChatClientInput } from "./trigger-agent-contract";

export function resolveThreadModelRequest(
  thread: Pick<Doc<"threads">, "agentProvider" | "agentModel" | "agentReasoningEffort">,
  requested: AgentChatClientInput,
) {
  const savedProvider = storedAgentProvider(thread.agentProvider);
  const changedModel = (requested.provider !== undefined && requested.provider !== savedProvider)
    || (requested.model !== undefined && requested.model !== thread.agentModel);
  return {
    provider: requested.provider ?? savedProvider,
    model: requested.model ?? (changedModel || !savedProvider ? undefined : thread.agentModel),
    reasoningEffort: requested.reasoningEffort ?? (changedModel ? undefined : storedReasoningEffort(thread.agentReasoningEffort)),
  };
}
