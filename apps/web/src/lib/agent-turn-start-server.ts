import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import { r2KeyOf, stripAutoprMetadata } from "@autopr/shared/prompt-file-part";
import { idempotencyKeys, tasks } from "@trigger.dev/sdk";
import { convertToModelMessages, type UIMessage } from "ai";
import { ConvexError } from "convex/values";
import { Effect, Option, Schema } from "effect";
import { nanoid } from "nanoid";

import { createAgentModelOptions } from "#/lib/agent-auth-server";
import { revokeAgentModelGrant } from "#/lib/agent-auth-runtime-server";
import { createAgentPersistenceGrant } from "#/lib/agent-persistence";
import { ApiError, loadThread, readySandbox } from "#/lib/api-route-server";
import { sanitizeMessageForModelConversion, type StoredMessageRow, toUIMessage } from "#/lib/chat-messages";
import { ConvexCallError, ConvexServer } from "#/lib/convex-server";
import { loadThreadPullRequestCiContext } from "#/lib/pull-request-ci-server";
import { resolvePlanningModelRequests, resolveThreadModelRequest } from "#/lib/thread-agent-settings";
import { prepareThreadMachine } from "#/lib/thread-machine-server";
import {
  AGENT_IDEMPOTENCY_KEY_TTL,
  AGENT_TASK_ID,
  type AgentChatClientInput,
  type AgentModelOptions,
  agentRunTags,
  buildThreadRunContext,
} from "#/lib/trigger-agent-contract";
import { lookupTriggerAgentRun, reconcileThreadWithTriggerRun, triggerCall } from "#/lib/trigger-agent-run-server";
import type { agentTask } from "#/trigger/agent";

export class AgentModelUnavailable extends Schema.TaggedError<AgentModelUnavailable>()("AgentModelUnavailable", {
  cause: Schema.Defect(),
}) {}

export type ThreadParams = { projectId: string; threadId: string };

export interface AgentTurnInput extends AgentChatClientInput {
  readonly message: UIMessage;
  readonly automatic?: { readonly wakeKey: string; readonly feedbackCursor?: string };
}

const TurnConflictData = Schema.Struct({
  code: Schema.Literals(["AGENT_RUN_ACTIVE", "GIT_OPERATION_ACTIVE", "AUTOPILOT_WAKE_STALE", "THREAD_MACHINE_DELETING"]),
});

const turnConflictMessages = {
  AGENT_RUN_ACTIVE: "An agent run is already active for this thread.",
  GIT_OPERATION_ACTIVE: "A Git operation is running for this thread. Try again when it finishes.",
  AUTOPILOT_WAKE_STALE: "Autopilot no longer wants this turn.",
  THREAD_MACHINE_DELETING: "This thread's machine is being deleted.",
};

const turnConflict = <E>(error: E) => {
  const cause = error instanceof ConvexCallError ? error.cause : undefined;
  const conflict = cause instanceof ConvexError ? Schema.decodeUnknownOption(TurnConflictData)(cause.data) : Option.none();
  return Option.match(conflict, {
    onNone: () => error,
    onSome: ({ code }) => new ApiError({ status: 409, code, message: turnConflictMessages[code] }),
  });
};

const SIDE_THREAD_BOUNDARY: UIMessage = {
  id: "side-thread-boundary",
  role: "user",
  parts: [{
    type: "text",
    text: "Everything above is the main thread. A side thread starts here: the user opened it to explore a direction without adding it to the main conversation. Answer the messages below. You share the main thread's machine and checkout.",
  }],
};

const RunMetadata = Schema.Struct({
  userMessageId: Schema.optional(Schema.Unknown),
  assistantMessageId: Schema.optional(Schema.Unknown),
});

const refreshR2FileUrlsForModel = Effect.fnUntraced(function* (message: UIMessage) {
  const convex = yield* ConvexServer;
  const parts = yield* Effect.forEach(message.parts, (part) => {
    const key = r2KeyOf(part);
    if (!key || part.type !== "file") return Effect.succeed(stripAutoprMetadata(part));
    return Effect.map(convex.query(api.imageUploads.getUrl, { key }), (url) => stripAutoprMetadata({ ...part, url }));
  }, { concurrency: "unbounded" });
  return { ...message, parts };
});

export const startThreadAgentTurn = Effect.fn("startThreadAgentTurn")(function* (
  request: Request,
  params: ThreadParams,
  input: AgentTurnInput,
) {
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
        return { runId: currentRunId, assistantMessageId: typeof assistantMessageId === "string" ? assistantMessageId : undefined };
      }
      return yield* new ApiError({ status: 409, code: "AGENT_RUN_ACTIVE", message: "An agent run is already active for this thread." });
    }
    yield* reconcileThreadWithTriggerRun(threadId, currentRunId, lookup.status === "found" ? lookup.run : null);
  }

  const parentThreadId = thread.parentThreadId;
  const machineThread = parentThreadId
    ? (yield* loadThread({ projectId, threadId: parentThreadId })).thread
    : thread;
  const [machine, pullRequestCi] = yield* Effect.all([
    prepareThreadMachine(project, machineThread),
    loadThreadPullRequestCiContext({ project, thread: machineThread }),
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
  if (model._tag === "Failure") return yield* new AgentModelUnavailable({ cause: model.failure });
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

  const userMessage = input.message;
  const run = yield* Effect.gen(function* () {
    const persistenceGrant = yield* createAgentPersistenceGrant;
    const [assistantMessageId, dbMessages, parentMessages] = yield* Effect.all([
      convex.mutation(api.messages.createTurn, {
        projectId,
        threadId,
        userMessage: { messageId: userMessage.id, parts: userMessage.parts, metadata: userMessage.metadata },
        assistantMessageId: requestedAssistantMessageId,
        agentPersistenceTokenHash: persistenceGrant.tokenHash,
        automatic: input.automatic,
      }).pipe(Effect.mapError(turnConflict)),
      convex.action(api.messages.listByThreadHydrated, { threadId }),
      parentThreadId ? convex.action(api.messages.listByThreadHydrated, { threadId: parentThreadId }) : Effect.succeed([]),
    ], { concurrency: "unbounded" });
    const toModelUIMessages = (rows: StoredMessageRow[]): UIMessage[] => rows.flatMap((message) => {
      const uiMessage = toUIMessage(message);
      return uiMessage.role !== "assistant" || uiMessage.parts.length > 0 || uiMessage.id === assistantMessageId
        ? [uiMessage]
        : [];
    });
    const uiMessages = parentThreadId
      ? [...toModelUIMessages(parentMessages), SIDE_THREAD_BOUNDARY, ...toModelUIMessages(dbMessages)]
      : toModelUIMessages(dbMessages);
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
          ...buildThreadRunContext({
            project,
            userSettings,
            pullRequestCi,
            ...machine,
            thread: parentThreadId ? thread : machine.thread,
          }),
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

  yield* convex.mutation(api.threads.markRunStarted, { threadId, runId: run.id, assistantMessageId: run.assistantMessageId });
  return { runId: run.id, assistantMessageId: run.assistantMessageId };
});
