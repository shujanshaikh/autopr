import { createFileRoute } from "@tanstack/react-router";
import { createGrantLifecycle } from "@autopr/agent/grant-lifecycle";
import { api } from "@autopr/backend/convex/_generated/api";
import { idempotencyKeys, tasks } from "@trigger.dev/sdk";
import { convertToModelMessages, type UIMessage } from "ai";
import { nanoid } from "nanoid";
import { z } from "zod";

import { createAgentPersistenceGrant } from "#/lib/agent-persistence";
import {
  ApiError,
  flatErrorResponse,
  loadThread,
  readySandbox,
  resolveThreadWorkspace,
  toApiError,
} from "#/lib/api-route-server";
import { convexAction, convexMutation, convexQuery } from "#/lib/convex-server";
import { sanitizeMessageForModelConversion, toUIMessage, type StoredMessageRow } from "#/lib/chat-messages";
import {
  agentAuthErrorResponse,
  createAgentModelOptions,
  revokeAgentModelOptions,
} from "#/lib/agent-auth-server";
import {
  AGENT_IDEMPOTENCY_KEY_TTL,
  AGENT_TASK_ID,
  agentProjectTag,
  agentThreadTag,
  buildThreadRunContext,
} from "#/lib/trigger-agent-contract";
import {
  lookupTriggerAgentRun,
  reconcileThreadWithTriggerRun,
} from "#/lib/trigger-agent-run-server";
import {
  handleAgentChatRequest,
  isAgentChatRequest,
} from "#/lib/trigger-agent-chat-server";
import { resolveThreadModelRequest } from "#/lib/thread-agent-settings";
import type { agentTask } from "#/trigger/agent";

const agentRequestSchema = z.object({
  provider: z.enum(["openai-codex", "xai"]).optional(),
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
  message: z.object({
    id: z.string(),
    role: z.enum(["system", "user", "assistant"]),
    parts: z.array(z.any()),
    metadata: z.any().optional(),
  }),
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getR2Key(part: UIMessage["parts"][number]) {
  if (part.type !== "file" || !isRecord(part.providerMetadata)) {
    return null;
  }

  const autoprMetadata = part.providerMetadata.autopr;

  return isRecord(autoprMetadata) && typeof autoprMetadata.r2Key === "string"
    ? autoprMetadata.r2Key
    : null;
}

function stripAutoprProviderMetadata(part: UIMessage["parts"][number]) {
  if (part.type !== "file" || !isRecord(part.providerMetadata)) {
    return part;
  }

  const providerMetadata = { ...part.providerMetadata };
  delete providerMetadata.autopr;

  return {
    ...part,
    providerMetadata: Object.keys(providerMetadata).length > 0 ? providerMetadata : undefined,
  };
}

function acceptedAgentRunResponse(runId: string, assistantMessageId?: string) {
  return new Response(null, {
    status: 202,
    headers: {
      "x-trigger-run-id": runId,
      ...(assistantMessageId ? { "x-assistant-message-id": assistantMessageId } : {}),
    },
  });
}

async function refreshR2FileUrlsForModel(message: UIMessage): Promise<UIMessage> {
  const parts = await Promise.all(message.parts.map(async (part) => {
    const key = getR2Key(part);

    if (!key || part.type !== "file") {
      return stripAutoprProviderMetadata(part);
    }

    return stripAutoprProviderMetadata({
      ...part,
      url: await convexQuery(api.imageUploads.getUrl, { key }),
    });
  }));

  return {
    ...message,
    parts,
  };
}

async function POST(req: Request, params: { projectId: string; threadId: string }) {
  const body = await req.json().catch(() => null);
  const { projectId, threadId } = params;

  if (isAgentChatRequest(req, body)) {
    return await handleAgentChatRequest({
      request: req,
      body,
      projectId,
      threadId,
    });
  }

  const parsed = agentRequestSchema.safeParse(body);

  if (!parsed.success) {
    return flatErrorResponse(new ApiError(400, "INVALID_AGENT_REQUEST", "Send the latest UI message."));
  }

  let context;
  try {
    const [loaded, userSettings] = await Promise.all([
      loadThread(params),
      convexQuery(api.userSettings.get, {}),
    ]);
    readySandbox(loaded.project);
    context = { ...loaded, userSettings };
  } catch (error) {
    if (error instanceof ApiError) return flatErrorResponse(error);
    throw error;
  }
  const { project, thread, userSettings } = context;

  const requiredRunTags = [agentProjectTag(projectId), agentThreadTag(threadId)];
  if (thread.currentRunId) {
    const currentRunLookup = await lookupTriggerAgentRun(thread.currentRunId, requiredRunTags);

    if (currentRunLookup.status === "found" && !currentRunLookup.run.isCompleted) {
      if (currentRunLookup.run.metadata?.userMessageId === parsed.data.message.id) {
        const assistantMessageId = currentRunLookup.run.metadata?.assistantMessageId;
        return acceptedAgentRunResponse(
          thread.currentRunId,
          typeof assistantMessageId === "string" ? assistantMessageId : undefined,
        );
      }

      return flatErrorResponse(new ApiError(409, "AGENT_RUN_ACTIVE", "An agent run is already active for this thread."));
    }

    await reconcileThreadWithTriggerRun(
      threadId,
      thread.currentRunId,
      currentRunLookup.status === "found" ? currentRunLookup.run : null,
    );
  }

  let workspace: Awaited<ReturnType<typeof resolveThreadWorkspace>>;
  try {
    workspace = await resolveThreadWorkspace(projectId, thread);
  } catch (error) {
    return flatErrorResponse(toApiError(error, {
      status: 409,
      code: "THREAD_WORKSPACE_NOT_READY",
      message: "Could not prepare the thread worktree.",
    }));
  }

  const requestedAssistantMessageId = nanoid();
  const requestedModel = resolveThreadModelRequest(thread, parsed.data);
  const model = await createAgentModelOptions(
    req,
    requestedModel.provider,
    requestedModel.model,
    requestedModel.reasoningEffort,
    {
      taskId: AGENT_TASK_ID,
      contextId: `${projectId}:${threadId}:${requestedAssistantMessageId}`,
    },
  ).catch((error) =>
    error instanceof Error ? error : new Error("Could not load model credentials."),
  );

  if (model instanceof Error) {
    return agentAuthErrorResponse(model, "Could not load model credentials.");
  }

  const grantLifecycle = createGrantLifecycle(model, revokeAgentModelOptions);
  try {
    const userMessage = parsed.data.message as UIMessage;
    const persistenceGrant = await createAgentPersistenceGrant();
    const [assistantMessageId, dbMessages] = await Promise.all([
      convexMutation(api.messages.createTurn, {
        projectId,
        threadId,
        userMessage: {
          messageId: userMessage.id,
          parts: userMessage.parts,
          metadata: userMessage.metadata,
        },
        assistantMessageId: requestedAssistantMessageId,
        agentPersistenceTokenHash: persistenceGrant.tokenHash,
      }),
      convexAction(api.messages.listByThreadHydrated, { threadId }),
    ]);
    const uiMessages: UIMessage[] = dbMessages.flatMap((message: StoredMessageRow) => {
      const uiMessage = toUIMessage(message);
      return uiMessage.role !== "assistant" || uiMessage.parts.length > 0 || uiMessage.id === assistantMessageId
        ? [uiMessage]
        : [];
    });
    const modelInputMessages = [
      ...uiMessages,
      ...(uiMessages.some((message) => message.id === userMessage.id) ? [] : [userMessage]),
      ...(uiMessages.some((message) => message.id === assistantMessageId)
        ? []
        : [{ id: assistantMessageId, role: "assistant" as const, parts: [] }]),
    ];
    const messagesForModel = await Promise.all(modelInputMessages.map(refreshR2FileUrlsForModel));
    const sanitizedMessagesForModel = [];
    for (const message of messagesForModel) {
      const sanitizedMessage = sanitizeMessageForModelConversion(message);
      if (sanitizedMessage.id !== assistantMessageId || sanitizedMessage.parts.length > 0) {
        sanitizedMessagesForModel.push(sanitizedMessage);
      }
    }
    const [modelMessages, idempotencyKey] = await Promise.all([
      convertToModelMessages(sanitizedMessagesForModel),
      idempotencyKeys.create(
        ["agent", threadId, assistantMessageId],
        { scope: "global" },
      ),
    ]);
    const run = await tasks.trigger<typeof agentTask>(
      AGENT_TASK_ID,
      {
        messages: modelMessages,
        options: {
          ...buildThreadRunContext({ project, thread, userSettings, workspace }),
          assistantMessageId,
          persistenceToken: persistenceGrant.token,
          model,
        },
      },
      {
        idempotencyKey,
        idempotencyKeyTTL: AGENT_IDEMPOTENCY_KEY_TTL,
        tags: requiredRunTags,
        metadata: {
          projectId,
          threadId,
          userMessageId: userMessage.id,
          assistantMessageId,
        },
      },
    );

    grantLifecycle.transfer();

    await convexMutation(api.threads.markRunStarted, {
      threadId,
      runId: run.id,
    });

    return acceptedAgentRunResponse(run.id, assistantMessageId);
  } catch (error) {
    await grantLifecycle.release().catch((releaseError: unknown) => {
      console.error("Could not revoke the agent model grant", releaseError);
    });
    throw error;
  }
}

export const Route = createFileRoute("/api/project/$projectId/thread/$threadId/agent")({
  server: {
    handlers: { POST: ({ request, params }) => POST(request, params) },
  },
});
