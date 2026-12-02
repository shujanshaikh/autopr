import "@tanstack/react-start/server-only";

import type { AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { Effect } from "effect";

import { createCodexAgentModelOptions } from "#/lib/codex-auth-server";
import type { AgentModelOptions, AgentTaskId } from "#/lib/trigger-agent-contract";

export const createAgentModelOptions = Effect.fn("createAgentModelOptions")(function* <TTaskId extends AgentTaskId>(
  request: Request,
  _provider: AgentProvider | undefined,
  modelId: string | undefined,
  reasoningEffort: string | undefined,
  grantContext: { taskId: TTaskId; contextId: string },
) {
  const result: AgentModelOptions<TTaskId> = yield* createCodexAgentModelOptions(request, modelId, reasoningEffort, grantContext);
  return result;
});
