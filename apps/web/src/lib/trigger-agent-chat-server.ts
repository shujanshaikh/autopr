import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { isAgentProvider } from "@autopr/backend/convex/lib/agentModels";
import { auth } from "@trigger.dev/sdk";
import { chat } from "@trigger.dev/sdk/ai";
import { z } from "zod";

import { createAgentPersistenceGrant } from "#/lib/agent-persistence";
import { isRecord } from "@autopr/shared/is-record";
import {
  flatErrorResponse,
  loadThread,
  resolveThreadWorkspace,
  toApiError,
} from "#/lib/api-route-server";
import { convexMutation, convexQuery } from "#/lib/convex-server";
import { createAgentModelOptions } from "#/lib/agent-auth-server";
import { revokeAgentModelGrant } from "#/lib/agent-auth-runtime-server";
import { appendToTriggerSession } from "#/lib/trigger-session-append";
import {
  AGENT_CHAT_TASK_ID,
  AGENT_CHAT_OPERATION_HEADER,
  agentModelRequestSchema,
  agentRunTags,
  agentUserTag,
  buildThreadRunContext,
  type AgentChatClientData,
  type AgentChatClientInput,
} from "#/lib/trigger-agent-contract";
import type { agentChatTask } from "#/trigger/agent-chat";
import { resolveThreadModelRequest } from "#/lib/thread-agent-settings";

const APPEND_OPERATION = "append";

const sessionOperationSchema = z.discriminatedUnion("operation", [
  z.object({
    operation: z.literal("start-session"),
    clientData: agentModelRequestSchema.optional(),
  }),
  z.object({
    operation: z.literal("access-token"),
  }),
]);

const messageInputChunkSchema = z.object({
  kind: z.literal("message"),
  payload: z.object({
    chatId: z.string(),
    trigger: z.enum(["submit-message", "regenerate-message"]),
    metadata: z.record(z.string(), z.unknown()).optional(),
  }).passthrough(),
}).passthrough();

const stopInputChunkSchema = z.object({
  kind: z.literal("stop"),
}).passthrough();

const chatInputChunkSchema = z.union([
  messageInputChunkSchema,
  stopInputChunkSchema,
]);

type AgentUserSettings = {
  demoRecordingExperimentEnabled?: boolean;
} | null;

const startAgentChatSession = chat.createStartSessionAction<typeof agentChatTask>(
  AGENT_CHAT_TASK_ID,
  {
    triggerConfig: {
      machine: "small-1x",
      maxAttempts: 1,
      idleTimeoutInSeconds: 30,
    },
  },
);

function requestedClientData(metadata: Record<string, unknown> | undefined): AgentChatClientInput {
  return {
    provider: isAgentProvider(metadata?.provider) ? metadata.provider : undefined,
    model: typeof metadata?.model === "string" ? metadata.model : undefined,
    reasoningEffort:
      typeof metadata?.reasoningEffort === "string"
        ? metadata.reasoningEffort
        : undefined,
  };
}

function triggerApiBaseUrl() {
  const raw = process.env.TRIGGER_API_URL?.trim() || "https://api.trigger.dev";
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("TRIGGER_API_URL must be a valid HTTPS URL.");
  }
  if (url.protocol !== "https:") {
    throw new Error("TRIGGER_API_URL must use HTTPS.");
  }
  url.pathname = url.pathname.replace(/\/$/, "");
  return url;
}

async function createTrustedClientData(options: {
  request: Request;
  project: Doc<"projects">;
  thread: Doc<"threads">;
  userSettings: AgentUserSettings;
  requested: AgentChatClientInput;
}) {
  const requestedModel = resolveThreadModelRequest(options.thread, options.requested);
  const [workspace, model, persistenceGrant] = await Promise.all([
    resolveThreadWorkspace(options.project.projectId, options.thread),
    createAgentModelOptions(
      options.request,
      requestedModel.provider,
      requestedModel.model,
      requestedModel.reasoningEffort,
      {
        taskId: AGENT_CHAT_TASK_ID,
        contextId: `${options.project.projectId}:${options.thread.threadId}`,
      },
    ),
    createAgentPersistenceGrant(),
  ]);

  await convexMutation(api.threads.addAgentSessionPersistenceGrant, {
    threadId: options.thread.threadId,
    tokenHash: persistenceGrant.tokenHash,
  });

  return {
    ...buildThreadRunContext({ ...options, workspace }),
    persistenceToken: persistenceGrant.token,
    model,
  } satisfies AgentChatClientData;
}

async function mintSessionToken(chatId: string) {
  return await auth.createPublicToken({
    scopes: {
      read: { sessions: chatId },
      write: { sessions: chatId },
    },
    expirationTime: "1h",
  });
}

function forwardedInputHeaders(request: Request) {
  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) {
    return null;
  }

  const headers = new Headers({
    Authorization: authorization,
    "Content-Type": "application/json",
    "x-trigger-source": request.headers.get("x-trigger-source") ?? "sdk",
  });
  const partId = request.headers.get("x-part-id");
  if (partId) {
    headers.set("X-Part-Id", partId);
  }

  return headers;
}

async function proxyInputChunk(options: {
  request: Request;
  body: unknown;
  project: Doc<"projects">;
  thread: Doc<"threads">;
  userSettings: AgentUserSettings;
}) {
  const parsed = chatInputChunkSchema.safeParse(options.body);
  if (!parsed.success) {
    return Response.json({ error: "Invalid Trigger.dev chat input." }, { status: 400 });
  }

  const headers = forwardedInputHeaders(options.request);
  if (!headers) {
    return Response.json({ error: "Missing Trigger.dev session token." }, { status: 401 });
  }

  let inputChunk = parsed.data;
  let issuedModel: AgentChatClientData["model"] | undefined;
  if (inputChunk.kind === "message") {
    if (inputChunk.payload.chatId !== options.thread.threadId) {
      return Response.json({ error: "Chat session does not match this thread." }, { status: 409 });
    }
    if (options.project.sandboxStatus !== "ready" || !options.project.sandboxId) {
      return Response.json({ error: "Project sandbox is not ready yet." }, { status: 409 });
    }

    let trustedClientData: AgentChatClientData;
    try {
      trustedClientData = await createTrustedClientData({
        request: options.request,
        project: options.project,
        thread: options.thread,
        userSettings: options.userSettings,
        requested: requestedClientData(inputChunk.payload.metadata),
      });
    } catch (error) {
      return modelCredentialsErrorResponse(error);
    }
    issuedModel = trustedClientData.model;

    inputChunk = {
      ...inputChunk,
      payload: {
        ...inputChunk.payload,
        // Identity, project context, persistence grants, and model credential
        // grants are server-owned. Never merge browser claims into this object.
        metadata: trustedClientData,
      },
    };
  }

  const triggerBaseUrl = triggerApiBaseUrl();
  const appendUrl = new URL(
    `${triggerBaseUrl.pathname}/realtime/v1/sessions/${encodeURIComponent(options.thread.threadId)}/in/append`,
    triggerBaseUrl,
  );
  try {
    const response = await appendToTriggerSession({
      url: appendUrl.toString(),
      trustedOrigin: triggerBaseUrl.origin,
      headers,
      body: JSON.stringify(inputChunk),
      signal: options.request.signal,
    });
    if (!response.ok && issuedModel) {
      await revokeAgentModelGrant(issuedModel).catch(() => undefined);
    }
    return response;
  } catch (error) {
    if (issuedModel) {
      await revokeAgentModelGrant(issuedModel).catch(() => undefined);
    }
    throw error;
  }
}

/** Model credential failures keep their own status, so a disconnected provider is a 401. */
export function modelCredentialsErrorResponse(error: unknown) {
  return flatErrorResponse(toApiError(error, {
    status: 500,
    code: "MODEL_CREDENTIALS_FAILED",
    message: "Could not load model credentials.",
  }));
}

export function isAgentChatRequest(request: Request, body: unknown) {
  return (
    request.headers.get(AGENT_CHAT_OPERATION_HEADER) === APPEND_OPERATION ||
    (isRecord(body) &&
      (body.operation === "start-session" || body.operation === "access-token"))
  );
}

export async function handleAgentChatRequest(options: {
  request: Request;
  body: unknown;
  projectId: string;
  threadId: string;
}) {
  const [{ project, thread }, userSettings] = await Promise.all([
    loadThread(options),
    convexQuery(api.userSettings.get, {}),
  ]);

  if (options.request.headers.get(AGENT_CHAT_OPERATION_HEADER) === APPEND_OPERATION) {
    return await proxyInputChunk({
      request: options.request,
      body: options.body,
      project,
      thread,
      userSettings,
    });
  }

  const operation = sessionOperationSchema.safeParse(options.body);
  if (!operation.success) {
    return Response.json({ error: "Invalid agent chat operation." }, { status: 400 });
  }

  if (operation.data.operation === "access-token") {
    try {
      return Response.json({
        publicAccessToken: await mintSessionToken(options.threadId),
      });
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : "Could not mint chat token." },
        { status: 500 },
      );
    }
  }

  if (project.sandboxStatus !== "ready" || !project.sandboxId) {
    return Response.json({ error: "Project sandbox is not ready yet." }, { status: 409 });
  }

  let clientData: AgentChatClientData;
  try {
    clientData = await createTrustedClientData({
      request: options.request,
      project,
      thread,
      userSettings,
      requested: operation.data.clientData ?? {},
    });
  } catch (error) {
    return modelCredentialsErrorResponse(error);
  }

  try {
    const session = await startAgentChatSession({
      chatId: options.threadId,
      clientData,
      triggerConfig: {
        tags: [...agentRunTags(options), agentUserTag(thread.authorId)],
      },
      metadata: {
        projectId: options.projectId,
        threadId: options.threadId,
        authorId: thread.authorId,
      },
    });

    await convexMutation(api.threads.markAgentSessionCreated, {
      threadId: options.threadId,
    });

    return Response.json({
      publicAccessToken: session.publicAccessToken,
    });
  } catch (error) {
    await revokeAgentModelGrant(clientData.model).catch(() => undefined);
    return Response.json(
      { error: error instanceof Error ? error.message : "Could not start agent chat." },
      { status: 500 },
    );
  }
}
