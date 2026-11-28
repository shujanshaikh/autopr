import { createFileRoute } from "@tanstack/react-router";

import { api } from "@autopr/backend/convex/_generated/api";
import { r2KeyOf, stripAutoprMetadata } from "@autopr/shared/prompt-file-part";
import { ASSISTANT_MESSAGE_ID_HEADER, TRIGGER_RUN_ID_HEADER } from "@autopr/shared/run-stream";
import { idempotencyKeys, tasks } from "@trigger.dev/sdk";
import { convertToModelMessages, type UIMessage } from "ai";
import { Effect, Option, Schema } from "effect";
import { HttpServerRequest } from "effect/http";
import { nanoid } from "nanoid";

import { createAgentModelOptions } from "#/lib/agent-auth-server";
import { revokeAgentModelGrant } from "#/lib/agent-auth-runtime-server";
import { createAgentPersistenceGrant } from "#/lib/agent-persistence";
import {
  ApiError,
  loadThread,
  orApiError,
  readySandbox,
  resolveThreadWorkspace,
  runRoute,
} from "#/lib/api-route-server";
import { sanitizeMessageForModelConversion, type StoredMessageRow, toUIMessage } from "#/lib/chat-messages";
import { ConvexServer } from "#/lib/convex-server";
import { loadThreadPullRequestCiContext } from "#/lib/pull-request-ci-server";
import { resolvePlanningModelRequests, resolveThreadModelRequest } from "#/lib/thread-agent-settings";
import {
  AGENT_IDEMPOTENCY_KEY_TTL,
  AGENT_TASK_ID,
  AgentModelRequest,
  agentRunTags,
  buildThreadRunContext,
  type AgentModelOptions,
} from "#/lib/trigger-agent-contract";
import {
  handleAgentChatRequest,
  isAgentChatRequest,
  modelCredentialsErrorResponse,
} from "#/lib/trigger-agent-chat-server";
import { lookupTriggerAgentRun, reconcileThreadWithTriggerRun, triggerCall } from "#/lib/trigger-agent-run-server";
import type { agentTask } from "#/trigger/agent";

type ThreadParams = { projectId: string; threadId: string };

const AgentRequest = Schema.Struct({
  ...AgentModelRequest.fields,
  message: Schema.Struct({
    id: Schema.String,
    role: Schema.Literals(["system", "user", "assistant"]),
    parts: Schema.Array(Schema.Unknown),
    metadata: Schema.optional(Schema.Unknown),
  }),
});

const RunMetadata = Schema.Struct({
  userMessageId: Schema.optional(Schema.Unknown),
  assistantMessageId: Schema.optional(Schema.Unknown),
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

const refreshR2FileUrlsForModel = Effect.fnUntraced(function* (message: UIMessage) {
  const convex = yield* ConvexServer;
  const parts = yield* Effect.forEach(message.parts, (part) => {
    const key = r2KeyOf(part);
    if (!key || part.type !== "file") return Effect.succeed(stripAutoprMetadata(part));
    return Effect.map(convex.query(api.imageUploads.getUrl, { key }), (url) => stripAutoprMetadata({ ...part, url }));
  }, { concurrency: "unbounded" });
  return { ...message, parts };
});

const startAgentRun = Effect.fn("startAgentRun")(function* (request: Request, params: ThreadParams, body: unknown) {
  const decoded = Schema.decodeUnknownOption(AgentRequest)(body);
  if (Option.isNone(decoded)) {
    return yield* new ApiError({ status: 400, code: "INVALID_AGENT_REQUEST", message: "Send the latest UI message." });
  }
  const input = decoded.value;
  const { projectId, threadId } = params;
  const convex = yield* ConvexServer;

  const [{ project, thread }, userSettings] = yield* Effect.all([
    loadThread(params),
    convex.query(api.userSettings.get, {}),
  ], { concurrency: "unbounded" });
  yield* readySandbox(project);

  if (thread.currentRunId) {
    const currentRunId = thread.currentRunId;
    const lookup = yield* lookupTriggerAgentRun(currentRunId, params);
    if (lookup.status === "found" && !lookup.run.isCompleted) {
      const metadata = Schema.decodeUnknownOption(RunMetadata)(lookup.run.metadata ?? {});
      if (Option.isSome(metadata) && metadata.value.userMessageId === input.message.id) {
        const { assistantMessageId } = metadata.value;
        return acceptedAgentRunResponse(currentRunId, typeof assistantMessageId === "string" ? assistantMessageId : undefined);
      }
      return yield* new ApiError({ status: 409, code: "AGENT_RUN_ACTIVE", message: "An agent run is already active for this thread." });
    }
    yield* reconcileThreadWithTriggerRun(threadId, currentRunId, lookup.status === "found" ? lookup.run : null);
  }

  const [workspace, pullRequestCi] = yield* Effect.all([
    resolveThreadWorkspace(projectId, thread).pipe(orApiError({
      status: 409,
      code: "THREAD_WORKSPACE_NOT_READY",
      message: "Could not prepare the thread worktree.",
    })),
    loadThreadPullRequestCiContext({ project, thread }),
  ], { concurrency: "unbounded" });

  const requestedAssistantMessageId = nanoid();
  const requestedModel = resolveThreadModelRequest(thread, input);
  const model = yield* Effect.result(createAgentModelOptions(
    request,
    requestedModel.provider,
    requestedModel.model,
    requestedModel.reasoningEffort,
    { taskId: AGENT_TASK_ID, contextId: `${projectId}:${threadId}:${requestedAssistantMessageId}` },
  ));
  if (model._tag === "Failure") return modelCredentialsErrorResponse(model.failure);
  const revokeModelGrants = (models: readonly AgentModelOptions[]) =>
    Effect.forEach(models, (grant) => revokeAgentModelGrant(grant).pipe(
      Effect.catch((error) => Effect.logError("Could not revoke the agent model grant", error)),
    ), { discard: true });
  const recommendedPlanner = thread.agentSettings?.autoPlanningModel
    ? yield* convex.query(api.agentMetrics.recommendation, { role: "planner" }).pipe(
      Effect.catch((error) => Effect.as(Effect.logWarning("Could not load the planner recommendation", error), null)),
    )
    : null;
  let planningGrant: AgentModelOptions<typeof AGENT_TASK_ID> | undefined;
  for (const planningRequest of resolvePlanningModelRequests(thread, model.success, recommendedPlanner ?? undefined)) {
    const planningModel = yield* Effect.result(createAgentModelOptions(
      request,
      planningRequest.provider,
      planningRequest.model,
      planningRequest.reasoningEffort,
      { taskId: AGENT_TASK_ID, contextId: `${projectId}:${threadId}:${requestedAssistantMessageId}:plan` },
    ));
    if (planningModel._tag === "Success") {
      planningGrant = planningModel.success;
      break;
    }
    yield* Effect.logWarning("Planning model unavailable; trying the next planning model", planningModel.failure);
  }

  const userMessage = input.message as UIMessage;
  const run = yield* Effect.gen(function* () {
    const persistenceGrant = yield* createAgentPersistenceGrant;
    const [assistantMessageId, dbMessages] = yield* Effect.all([
      convex.mutation(api.messages.createTurn, {
        projectId,
        threadId,
        userMessage: { messageId: userMessage.id, parts: userMessage.parts, metadata: userMessage.metadata },
        assistantMessageId: requestedAssistantMessageId,
        agentPersistenceTokenHash: persistenceGrant.tokenHash,
      }),
      convex.action(api.messages.listByThreadHydrated, { threadId }),
    ], { concurrency: "unbounded" });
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
    const messagesForModel = yield* Effect.forEach(modelInputMessages, refreshR2FileUrlsForModel, { concurrency: "unbounded" });
    const sanitizedMessagesForModel = messagesForModel
      .map(sanitizeMessageForModelConversion)
      .filter((message) => message.id !== assistantMessageId || message.parts.length > 0);
    const [modelMessages, idempotencyKey] = yield* Effect.all([
      Effect.promise(() => convertToModelMessages(sanitizedMessagesForModel)),
      triggerCall(() => idempotencyKeys.create(["agent", threadId, assistantMessageId], { scope: "global" })),
    ], { concurrency: "unbounded" });
    const started = yield* triggerCall(() => tasks.trigger<typeof agentTask>(
      AGENT_TASK_ID,
      {
        messages: modelMessages,
        options: {
          ...buildThreadRunContext({ project, thread, userSettings, workspace, pullRequestCi }),
          assistantMessageId,
          persistenceToken: persistenceGrant.token,
          model: model.success,
          ...(planningGrant ? { planningModel: planningGrant } : {}),
        },
      },
      {
        idempotencyKey,
        idempotencyKeyTTL: AGENT_IDEMPOTENCY_KEY_TTL,
        tags: agentRunTags(params),
        metadata: { projectId, threadId, userMessageId: userMessage.id, assistantMessageId },
      },
    ));
    return { id: started.id, assistantMessageId };
  }).pipe(
    Effect.onError(() => revokeModelGrants(planningGrant ? [model.success, planningGrant] : [model.success])),
  );

  yield* convex.mutation(api.threads.markRunStarted, { threadId, runId: run.id });
  return acceptedAgentRunResponse(run.id, run.assistantMessageId);
});

const start = Effect.fn("agentRoute")(function* (request: Request, params: ThreadParams) {
  const body = yield* HttpServerRequest.HttpServerRequest.use((serverRequest) => serverRequest.json).pipe(
    Effect.orElseSucceed(() => null),
  );
  if (isAgentChatRequest(request, body)) {
    return yield* handleAgentChatRequest({ request, body, projectId: params.projectId, threadId: params.threadId });
  }
  return yield* startAgentRun(request, params, body);
});

export const Route = createFileRoute("/api/project/$projectId/thread/$threadId/agent")({
  server: {
    handlers: { POST: ({ request, params }) => runRoute(request, start(request, params)) },
  },
});
