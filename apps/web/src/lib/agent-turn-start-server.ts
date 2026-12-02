import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { r2KeyOf, stripAutoprMetadata } from "@autopr/shared/prompt-file-part";
import { idempotencyKeys, tasks } from "@trigger.dev/sdk";
import { convertToModelMessages, type UIMessage } from "ai";
import { ConvexError } from "convex/values";
import { Effect, Fiber, Option, Schema } from "effect";
import { nanoid } from "nanoid";

import { createAgentModelOptions } from "#/lib/agent-auth-server";
import { revokeAgentModelGrant } from "#/lib/agent-auth-runtime-server";
import { createAgentPersistenceGrant } from "#/lib/agent-persistence";
import { ApiError, loadThread } from "#/lib/api-route-server";
import { harnessesWithKeys, readHarnessKeys, requireHarnessKey } from "#/lib/harness-keys-server";
import { formatRoster } from "#/lib/pilot-report";
import { sanitizeMessageForModelConversion, type StoredMessageRow, toUIMessage } from "#/lib/chat-messages";
import { ConvexCallError, ConvexServer } from "#/lib/convex-server";
import { loadThreadPullRequestCiContext } from "#/lib/pull-request-ci-server";
import { resolveThreadModelRequest } from "#/lib/thread-agent-settings";
import { prepareThreadMachine } from "#/lib/thread-machine-server";
import { WorkOSSession } from "#/lib/workos-session";
import {
  AGENT_IDEMPOTENCY_KEY_TTL,
  AGENT_TASK_ID,
  type AgentChatClientInput,
  agentRunTags,
  buildThreadRunContext,
  type PilotRunContext,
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
  code: Schema.Literals(["AGENT_RUN_ACTIVE", "GIT_OPERATION_ACTIVE", "AUTOPILOT_WAKE_STALE", "PILOT_WAKE_STALE", "THREAD_MACHINE_DELETING"]),
});

const turnConflictMessages = {
  AGENT_RUN_ACTIVE: "An agent run is already active for this thread.",
  GIT_OPERATION_ACTIVE: "A Git operation is running for this thread. Try again when it finishes.",
  AUTOPILOT_WAKE_STALE: "Autopilot no longer wants this turn.",
  PILOT_WAKE_STALE: "The Pilot no longer takes crew reports.",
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

const refreshR2FileUrlsForMessages = Effect.fnUntraced(function* (messages: ReadonlyArray<UIMessage>) {
  const keys = Array.from(new Set(messages.flatMap((message) =>
    message.parts.flatMap((part) => {
      if (part.type !== "file") return [];
      const key = r2KeyOf(part);
      return key ? [key] : [];
    }),
  )));
  const urls = new Map((keys.length > 0
    ? yield* ConvexServer.use((convex) => convex.query(api.imageUploads.getUrls, { keys }))
    : []).map(({ key, url }) => [key, url]));
  return messages.map((message) => ({
    ...message,
    parts: message.parts.map((part) => {
      const key = part.type === "file" ? r2KeyOf(part) : undefined;
      if (!key || part.type !== "file") return stripAutoprMetadata(part);
      return stripAutoprMetadata({ ...part, url: urls.get(key) ?? part.url });
    }),
  }));
});

const loadPilotRunContext = Effect.fn("loadPilotRunContext")(function* (thread: Doc<"threads">) {
  const convex = yield* ConvexServer;
  if (thread.pilot) {
    const roster = yield* convex.query(api.pilots.roster, { pilotThreadId: thread.threadId }).pipe(
      Effect.map(({ crew }) => formatRoster(crew)),
      Effect.catch((error) => Effect.as(Effect.logWarning("Could not load the Pilot's crew", error), undefined)),
    );
    return {
      role: "pilot",
      threadId: thread.threadId,
      name: thread.title,
      organizationId: thread.pilot.organizationId,
      roster,
    } satisfies PilotRunContext;
  }
  if (!thread.pilotThreadId) return undefined;
  const pilot = yield* convex.query(api.threads.get, { threadId: thread.pilotThreadId }).pipe(
    Effect.catch((error) => Effect.as(Effect.logWarning("Could not load the thread's Pilot", error), null)),
  );
  return pilot?.pilot
    ? { role: "crew", threadId: pilot.threadId, name: pilot.title, organizationId: pilot.pilot.organizationId } satisfies PilotRunContext
    : undefined;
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
  const requestedAssistantMessageId = nanoid();
  const requestedModel = resolveThreadModelRequest(thread, input);
  const auth = yield* WorkOSSession.use((session) => session.requireAuth);
  const keys = yield* readHarnessKeys(auth.user.id);
  const harness = requestedModel.provider ?? harnessesWithKeys(keys)[0];
  if (!harness) {
    return yield* new ApiError({
      status: 409,
      code: "HARNESS_KEY_MISSING",
      message: "Add an Anthropic or OpenAI API key in Settings → Models before sending a prompt.",
    });
  }
  yield* requireHarnessKey(keys, harness);
  const issuingModel = yield* Effect.forkChild(Effect.result(createAgentModelOptions(
    request,
    requestedModel.provider,
    requestedModel.model,
    requestedModel.reasoningEffort,
    { taskId: AGENT_TASK_ID, contextId: `${projectId}:${threadId}:${requestedAssistantMessageId}` },
  )));
  const [machine, pullRequestCi] = yield* Effect.gen(function* () {
    const machineThread = parentThreadId
      ? (yield* loadThread({ projectId, threadId: parentThreadId })).thread
      : thread;
    return yield* Effect.all([
      prepareThreadMachine(project, machineThread),
      loadThreadPullRequestCiContext({ project, thread: machineThread }),
    ], { concurrency: "unbounded" });
  }).pipe(Effect.onError(() => Fiber.join(issuingModel).pipe(
    Effect.flatMap((issued) => issued._tag === "Success" ? revokeAgentModelGrant(issued.success) : Effect.void),
    Effect.catchCause((cause) => Effect.logError("Could not revoke the agent model grant", cause)),
  )));

  const model = yield* Fiber.join(issuingModel);
  if (model._tag === "Failure") return yield* new AgentModelUnavailable({ cause: model.failure });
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
    const messagesForModel = yield* refreshR2FileUrlsForMessages(modelInputMessages);
    const sanitizedMessagesForModel = messagesForModel
      .map(sanitizeMessageForModelConversion)
      .filter((message) => message.id !== assistantMessageId || message.parts.length > 0);
    const [modelMessages, idempotencyKey, pilot] = yield* Effect.all([
      Effect.promise(() => convertToModelMessages(sanitizedMessagesForModel)),
      triggerCall(() => idempotencyKeys.create(["agent", threadId, assistantMessageId], { scope: "global" })),
      Effect.flatMap(convex.query(api.threads.get, { threadId }), (reserved) => loadPilotRunContext(reserved ?? thread)),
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
            pilot,
            ...machine,
            thread: parentThreadId ? thread : machine.thread,
          }),
          assistantMessageId,
          persistenceToken: persistenceGrant.token,
          model: model.success,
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
    Effect.onError(() => revokeAgentModelGrant(model.success).pipe(
      Effect.catch((error) => Effect.logError("Could not revoke the agent model grant", error)),
    )),
  );

  yield* convex.mutation(api.threads.markRunStarted, { threadId, runId: run.id, assistantMessageId: run.assistantMessageId }).pipe(
    Effect.catch((error) => Effect.logWarning("The run launched but could not be marked started; the worker marks it when it begins", error)),
  );
  return { runId: run.id, assistantMessageId: run.assistantMessageId };
});
