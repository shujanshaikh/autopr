import { sandboxProviders } from "@autopr/config/sandbox-providers";
import { api } from "@autopr/backend/convex/_generated/api";
import { chat } from "@trigger.dev/sdk/ai";
import { fetchAction } from "convex/nextjs";
import { streamText, type UIMessage } from "ai";
import { z } from "zod";

import { compactPromptMessagesForModel } from "#/lib/agent-message-compaction";
import {
  agentRunIssueFromError,
  displayAgentError,
} from "#/lib/agent-run-issue";
import { createAgentTurnTools, startAgentTurn, type AgentTurnTools } from "#/lib/agent-turn";
import type { AssistantUsageMetadata } from "#/lib/agent-usage";
import {
  sanitizeAssistantPartsForPersistence,
  sanitizeStoppedAssistantParts,
  toUIMessage,
  type StoredMessageRow,
} from "#/lib/chat-messages";
import { revokeAgentModelGrant } from "#/lib/agent-auth-runtime-server";
import { isAgentReasoningEffortSupported } from "@autopr/backend/convex/lib/agentModels";
import { REASONING_EFFORTS } from "@autopr/backend/convex/lib/codexModels";
import { GROK_REASONING_EFFORTS } from "@autopr/backend/convex/lib/grokModels";
import {
  AGENT_CHAT_TASK_ID,
  type AgentChatClientData,
} from "#/lib/trigger-agent-contract";
import { convexOptions } from "#/trigger/convex";

// Trigger.dev hands run() the tool set from the tools hook; this finds that set's sub-agent binding.
const turnToolsBySet = new WeakMap<object, AgentTurnTools>();

const agentChatClientDataSchema = z.object({
  projectId: z.string().min(1),
  threadId: z.string().min(1),
  sandboxCacheKey: z.string().min(1),
  sandboxId: z.string().min(1).optional(),
  sandboxProvider: z.enum(sandboxProviders),
  sandboxWorkDir: z.string().min(1),
  repoUrl: z.string().min(1).optional(),
  repoBranch: z.string().min(1).optional(),
  persistenceToken: z.string().min(1),
  demoEnabled: z.boolean().optional(),
  computerUseEnabled: z.boolean().optional(),
  subAgentsEnabled: z.boolean().optional(),
  model: z.discriminatedUnion("provider", [
    z.object({
      provider: z.literal("openai-codex"),
      modelId: z.string().min(1),
      reasoningEffort: z.enum(REASONING_EFFORTS),
      promptCacheKey: z.string().min(1).optional(),
      credentialsGrantId: z.string().min(1),
      credentialsGrantContext: z.object({
        userId: z.string().min(1),
        taskId: z.literal(AGENT_CHAT_TASK_ID),
        contextId: z.string().min(1),
      }),
    }),
    z.object({
      provider: z.literal("xai"),
      modelId: z.string().min(1),
      reasoningEffort: z.enum(GROK_REASONING_EFFORTS).optional(),
      promptCacheKey: z.string().min(1).optional(),
      credentialsGrantId: z.string().min(1),
      credentialsGrantContext: z.object({
        userId: z.string().min(1),
        taskId: z.literal(AGENT_CHAT_TASK_ID),
        contextId: z.string().min(1),
      }),
    }).superRefine((model, context) => {
      if (model.reasoningEffort && !isAgentReasoningEffortSupported(model, model.reasoningEffort)) {
        context.addIssue({
          code: "custom",
          path: ["reasoningEffort"],
          message: `${model.reasoningEffort} reasoning is not supported by ${model.modelId}.`,
        });
      }
    }),
  ]),
}) satisfies z.ZodType<AgentChatClientData>;

const turnState = chat.local<{
  usageMetadata?: AssistantUsageMetadata;
}>({ id: "autopr-agent-turn" });

function requireClientData(
  clientData: AgentChatClientData | undefined,
  chatId: string,
): AgentChatClientData {
  if (!clientData || clientData.threadId !== chatId) {
    throw new Error("The authenticated agent context does not match this chat session.");
  }

  return clientData;
}

export const agentChatTask = chat.agent({
  id: AGENT_CHAT_TASK_ID,
  machine: "small-1x",
  maxTurns: 1_000,
  turnTimeout: "1h",
  idleTimeoutInSeconds: 30,
  exitAfterPreloadIdle: true,
  clientDataSchema: agentChatClientDataSchema,
  onBoot: () => {
    turnState.init({});
  },
  tools: async ({ chatId, clientData }) => {
    const turnTools = await createAgentTurnTools(requireClientData(clientData, chatId));
    turnToolsBySet.set(turnTools.tools, turnTools);
    return turnTools.tools;
  },
  hydrateMessages: async ({ chatId, clientData, incomingMessages }) => {
    const trusted = requireClientData(clientData, chatId);
    const messages = await fetchAction(
      api.messages.hydrateThreadFromAgentSession,
      {
        threadId: chatId,
        persistenceToken: trusted.persistenceToken,
        incomingMessages,
      },
      convexOptions(),
    );

    return messages.flatMap((message: StoredMessageRow) => {
      const uiMessage = toUIMessage(message);
      return uiMessage.role !== "assistant" || uiMessage.parts.length > 0
        ? [uiMessage]
        : [];
    });
  },
  onTurnStart: async ({ chatId, clientData, runId }) => {
    const trusted = requireClientData(clientData, chatId);
    turnState.usageMetadata = undefined;
    await fetchAction(
      api.threads.markAgentSessionTurnStartedFromAgent,
      {
        threadId: chatId,
        persistenceToken: trusted.persistenceToken,
        runId,
      },
      convexOptions(),
    );
  },
  prepareMessages: ({ messages }) => compactPromptMessagesForModel(messages),
  uiMessageStreamOptions: {
    onError: displayAgentError,
  },
  onBeforeTurnComplete: ({ writer }) => {
    if (turnState.usageMetadata) {
      writer.write({
        type: "message-metadata",
        messageMetadata: turnState.usageMetadata,
      });
    }
  },
  onTurnComplete: async ({
    chatId,
    clientData,
    ctx,
    error,
    lastEventId,
    responseMessage,
    runId,
    stopped,
  }) => {
    const trusted = requireClientData(clientData, chatId);
    const persistedResponse: UIMessage | undefined = responseMessage
      ? {
          ...responseMessage,
          parts:
            stopped || error
              ? sanitizeStoppedAssistantParts(responseMessage.parts)
              : sanitizeAssistantPartsForPersistence(responseMessage.parts),
          metadata: turnState.usageMetadata ?? responseMessage.metadata,
        }
      : undefined;

    try {
      await fetchAction(
        api.messages.completeAgentSessionTurnFromAgent,
        {
          threadId: chatId,
          persistenceToken: trusted.persistenceToken,
          runId,
          lastEventId,
          responseMessage: persistedResponse,
          issue: error
            ? agentRunIssueFromError(error, runId, ctx.attempt.number)
            : undefined,
        },
        convexOptions(),
      );
    } finally {
      await revokeAgentModelGrant(trusted.model).catch((revokeError) => {
        console.error("Failed to revoke the model credential grant", revokeError);
      });
    }
  },
  run: async ({ chatId, clientData, messages, signal, tools }) => {
    const trusted = requireClientData(clientData, chatId);
    const turnTools = turnToolsBySet.get(tools);
    if (!turnTools) {
      throw new Error("The sub-agent runtime is unavailable for this chat turn.");
    }
    const turn = await startAgentTurn({
      context: trusted,
      turnTools,
      transport: "session",
      messages,
      signal,
    });

    return streamText({
      ...chat.toStreamTextOptions({ tools }),
      ...turn.options,
      onEnd: ({ steps }) => {
        turnState.usageMetadata = turn.usage(steps);
      },
    });
  },
});
