import "@tanstack/react-start/server-only";

import { Effect } from "effect";

import { GrokAccounts, grokAgentGrants, GrokConnectionError } from "#/lib/grok-auth-runtime-server";
import type { AgentTaskId, GrokAgentModelOptions } from "#/lib/trigger-agent-contract";
import { WorkOSSession } from "#/lib/workos-session";

const signedInUserId = WorkOSSession.use((session) => session.requireAuth).pipe(Effect.map((auth) => auth.user.id));

export const startAuthenticatedGrokDeviceAuthorization = Effect.gen(function* () {
  const userId = yield* signedInUserId;
  return yield* GrokAccounts.use((accounts) => accounts.startDeviceAuthorization(userId));
});

export const pollAuthenticatedGrokDeviceAuthorization = Effect.fn("pollAuthenticatedGrokDeviceAuthorization")(function* (flowId: string) {
  const userId = yield* signedInUserId;
  return yield* GrokAccounts.use((accounts) => accounts.pollDeviceAuthorization(userId, flowId));
});

export const getAuthenticatedGrokConnectionStatus = Effect.gen(function* () {
  const userId = yield* signedInUserId;
  return yield* GrokAccounts.use((accounts) => accounts.connectionStatus(userId));
});

export const disconnectAuthenticatedGrok = Effect.gen(function* () {
  const userId = yield* signedInUserId;
  yield* GrokAccounts.use((accounts) => accounts.disconnect(userId));
});

/** The serializable Grok options for a Trigger.dev agent run, with a grant the worker redeems for the user's session. */
export const createGrokAgentModelOptions = Effect.fn("createGrokAgentModelOptions")(function* <TTaskId extends AgentTaskId>(
  modelId: string | undefined,
  grantContext: { taskId: TTaskId; contextId: string },
) {
  const userId = yield* signedInUserId;
  const status = yield* GrokAccounts.use((accounts) => accounts.connectionStatus(userId));
  if (!status.connected) {
    return yield* new GrokConnectionError({ message: "Connect Grok before starting an AI stream.", status: 401 });
  }
  const selectedModel = modelId?.trim() || status.models[0];
  if (!selectedModel || !status.models.includes(selectedModel)) {
    return yield* new GrokConnectionError({ message: "Selected Grok model is not available for this subscription.", status: 400 });
  }
  const credentialsGrantContext = { userId, ...grantContext };
  const credentialsGrantId = yield* grokAgentGrants.create(credentialsGrantContext);
  return {
    provider: "xai",
    modelId: selectedModel,
    credentialsGrantId,
    credentialsGrantContext,
  } satisfies GrokAgentModelOptions<TTaskId>;
});
