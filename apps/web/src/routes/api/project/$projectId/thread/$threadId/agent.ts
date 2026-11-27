import { createFileRoute } from "@tanstack/react-router";

import { api } from "@autopr/backend/convex/_generated/api";
import { idempotencyKeys, tasks } from "@trigger.dev/sdk";
import { convertToModelMessages, type UIMessage } from "ai";
import { nanoid } from "nanoid";
import { z } from "zod";

import { createAgentPersistenceGrant } from "#/lib/agent-persistence";
import { r2KeyOf, stripAutoprMetadata } from "@autopr/shared/prompt-file-part";
import { ASSISTANT_MESSAGE_ID_HEADER, TRIGGER_RUN_ID_HEADER } from "@autopr/shared/run-stream";
import {
  ApiError,
  flatErrorResponse,
  loadThread,
  readySandbox,
  resolveThreadWorkspace,
  respondWithApiErrors,
  toApiError,
} from "#/lib/api-route-server";
import { convexAction, convexMutation, convexQuery } from "#/lib/convex-server";
import { sanitizeMessageForModelConversion, toUIMessage, type StoredMessageRow } from "#/lib/chat-messages";
import { createAgentModelOptions } from "#/lib/agent-auth-server";
import { revokeAgentModelGrant } from "#/lib/agent-auth-runtime-server";
import {
  AGENT_IDEMPOTENCY_KEY_TTL,
  AGENT_TASK_ID,
  agentModelRequestSchema,
  agentRunTags,
  buildThreadRunContext,
} from "#/lib/trigger-agent-contract";
import {
  lookupTriggerAgentRun,
  reconcileThreadWithTriggerRun,
} from "#/lib/trigger-agent-run-server";
import {
  handleAgentChatRequest,
  isAgentChatRequest,
  modelCredentialsErrorResponse,
} from "#/lib/trigger-agent-chat-server";
import { resolveThreadModelRequest } from "#/lib/thread-agent-settings";
import type { agentTask } from "#/trigger/agent";

const agentRequestSchema = agentModelRequestSchema.extend({
  message: z.object({
    id: z.string(),
    role: z.enum(["system", "user", "assistant"]),
    parts: z.array(z.any()),
    metadata: z.any().optional(),
  }),
});

function acceptedAgentRunResponse(runId: string, assistantMessageId?: string) {
  return new Response(null, {
    status: 202,
    headers: {
      [TRIGGER_RUN_ID_HEADER]: runId,
      ...(assistantMessageId ? { [ASSISTANT_MESSAGE_ID_HEADER]: assistantMessageId } : {}),
    },
  });
}

async function refreshR2FileUrlsForModel(message: UIMessage): Promise<UIMessage> {
  const parts = await Promise.all(message.parts.map(async (part) => {
    const key = r2KeyOf(part);

    if (!key || part.type !== "file") {
      return stripAutoprMetadata(part);
    }

    return stripAutoprMetadata({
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
    throw new ApiError(400, "INVALID_AGENT_REQUEST", "Send the latest UI message.");
  }

  const [{ project, thread }, userSettings] = await Promise.all([
    loadThread(params),
    convexQuery(api.userSettings.get, {}),
  ]);
  readySandbox(project);

  if (thread.currentRunId) {
    const currentRunLookup = await lookupTriggerAgentRun(thread.currentRunId, params);

    if (currentRunLookup.status === "found" && !currentRunLookup.run.isCompleted) {
      if (currentRunLookup.run.metadata?.userMessageId === parsed.data.message.id) {
        const assistantMessageId = currentRunLookup.run.metadata?.assistantMessageId;
        return acceptedAgentRunResponse(
          thread.currentRunId,
          typeof assistantMessageId === "string" ? assistantMessageId : undefined,
        );
      }

      throw new ApiError(409, "AGENT_RUN_ACTIVE", "An agent run is already active for this thread.");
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
  ).catch((error: unknown) => modelCredentialsErrorResponse(error));
  if (model instanceof Response) return model;

  let triggered = false;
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
        tags: agentRunTags(params),
        metadata: {
          projectId,
          threadId,
          userMessageId: userMessage.id,
          assistantMessageId,
        },
      },
    );

    // The run owns the model grant from here and revokes it when it ends.
    triggered = true;

    await convexMutation(api.threads.markRunStarted, {
      threadId,
      runId: run.id,
    });

    return acceptedAgentRunResponse(run.id, assistantMessageId);
  } catch (error) {
    if (!triggered) {
      await revokeAgentModelGrant(model).catch((revokeError: unknown) => {
        console.error("Could not revoke the agent model grant", revokeError);
      });
    }
    throw error;
  }
}

export const Route = createFileRoute("/api/project/$projectId/thread/$threadId/agent")({
  server: {
    handlers: { POST: ({ request, params }) => respondWithApiErrors(() => POST(request, params)) },
  },
});
