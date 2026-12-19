import { activeRun, queuedRun } from "@autopr/shared/thread-run";
import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { catalogModel, PROVIDER_LABELS, selectAgentReasoningEffort } from "@autopr/backend/convex/lib/agentModels";
import type { AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { machineOwnerId } from "@autopr/backend/convex/lib/subagent";
import { r2KeyOf, stripAutoprMetadata } from "@autopr/shared/prompt-file-part";
import { idempotencyKeys, tasks } from "@trigger.dev/sdk";
import type { UIMessage } from "ai";
import { ConvexError } from "convex/values";
import { Clock, Effect, Option, Schema } from "effect";
import { nanoid } from "nanoid";

import { createAgentPersistenceGrant } from "#/lib/agent-persistence";
import { ApiError, loadThread } from "#/lib/api-route-server";
import { chatGPTModels } from "#/lib/chatgpt-server";
import { agentGitConventionsNote } from "#/lib/git-conventions";
import { userGitConventions } from "#/lib/git-conventions-server";
import { modelCatalog } from "#/lib/harness-catalog-server";
import { activeChatGPT, providersWithKeys, readHarnessKeys } from "#/lib/harness-keys-server";
import { crewTranscript, formatRoster } from "#/lib/pilot-report";
import { type ConvexCallError, ConvexServer } from "#/lib/convex-server";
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
  type TurnModel,
} from "#/lib/trigger-agent-contract";
import { isTriggerRunVisibilityPending, lookupTriggerAgentRun, reconcileThreadWithTriggerRun, triggerCall } from "#/lib/trigger-agent-run-server";
import type { agentTask } from "#/trigger/agent";

export type ThreadParams = { projectId: string; threadId: string };

export interface AgentTurnInput extends AgentChatClientInput {
  readonly message: UIMessage;
  readonly automatic?: { readonly wakeKey: string; readonly feedbackCursor?: string };
}

const TurnConflictData = Schema.Struct({
  code: Schema.Literals([
    "AGENT_RUN_ACTIVE",
    "GIT_OPERATION_ACTIVE",
    "AUTOPILOT_WAKE_STALE",
    "PILOT_WAKE_STALE",
    "SUBAGENT_WAKE_STALE",
    "THREAD_MACHINE_DELETING",
  ]),
});

const turnConflictMessages = {
  AGENT_RUN_ACTIVE: "An agent run is already active for this thread.",
  GIT_OPERATION_ACTIVE: "A Git operation is running for this thread. Try again when it finishes.",
  AUTOPILOT_WAKE_STALE: "Autopilot no longer wants this turn.",
  PILOT_WAKE_STALE: "The Pilot no longer takes crew reports.",
  SUBAGENT_WAKE_STALE: "This thread has taken as many subagent reports as it can without a message from the user.",
  THREAD_MACHINE_DELETING: "This thread's machine is being deleted.",
};

const TurnConflict = Schema.Union([
  TurnConflictData,
  Schema.Struct({ code: Schema.Literal("AGENT_TURN_EXISTS"), assistantMessageId: Schema.String }),
]);

const turnConflict = Effect.fnUntraced(function* (error: ConvexCallError) {
  const { cause } = error;
  const conflict = cause instanceof ConvexError ? Schema.decodeUnknownOption(TurnConflict)(cause.data) : Option.none();
  if (Option.isNone(conflict)) return yield* error;
  const { code } = conflict.value;
  if (code === "AGENT_TURN_EXISTS") return conflict.value;
  return yield* new ApiError({ status: 409, code, message: turnConflictMessages[code] });
});

const RunMetadata = Schema.Struct({
  userMessageId: Schema.optional(Schema.Unknown),
  assistantMessageId: Schema.optional(Schema.Unknown),
});

const turnExists = () =>
  Effect.fail(new ApiError({ status: 409, code: "AGENT_TURN_EXISTS", message: "This message has already been submitted." }));

const existingTurn = Effect.fn("existingTurn")(function* (params: ThreadParams, assistantMessageId: string) {
  const convex = yield* ConvexServer;
  const readThread = convex.query(api.threads.get, { threadId: params.threadId });
  let thread = yield* readThread;
  for (let delay = 100; ; delay = Math.min(delay * 2, 1_500)) {
    const queued = queuedRun(thread);
    if (queued?.assistantMessageId !== assistantMessageId) break;
    const remaining = queued.expiresAt - (yield* Clock.currentTimeMillis);
    if (remaining <= 0) return yield* turnExists();
    thread = yield* readThread.pipe(
      Effect.delay(delay),
      Effect.timeoutOrElse({ duration: remaining, orElse: turnExists }),
    );
  }
  const running = activeRun(thread);
  if (running?.assistantMessageId === assistantMessageId) return { runId: running.runId, assistantMessageId };
  if (!thread?.run && thread?.lastRun) {
    const { runId } = thread.lastRun;
    const lookup = yield* lookupTriggerAgentRun(runId, params).pipe(Effect.orElseSucceed(() => undefined));
    if (lookup?.status === "found" && lookup.run.metadata?.assistantMessageId === assistantMessageId) {
      return { runId, assistantMessageId };
    }
  }
  return yield* turnExists();
}, Effect.timeoutOrElse({ duration: "10 seconds", orElse: turnExists }));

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
  params: ThreadParams,
  input: AgentTurnInput,
) {
  const { projectId, threadId } = params;
  const convex = yield* ConvexServer;

  const { project, thread } = yield* loadThread(params);

  const currentRunId = activeRun(thread)?.runId;
  if (currentRunId) {
    const lookup = yield* lookupTriggerAgentRun(currentRunId, params);
    if (lookup.status === "found" && !lookup.run.isCompleted) {
      const metadata = Schema.decodeUnknownOption(RunMetadata)(lookup.run.metadata ?? {});
      if (Option.isSome(metadata) && metadata.value.userMessageId === input.message.id) {
        const { assistantMessageId } = metadata.value;
        return { runId: currentRunId, assistantMessageId: typeof assistantMessageId === "string" ? assistantMessageId : undefined };
      }
      return yield* new ApiError({ status: 409, code: "AGENT_RUN_ACTIVE", message: "An agent run is already active for this thread." });
    }
    if (lookup.status !== "not-found" || !isTriggerRunVisibilityPending(thread, currentRunId, yield* Clock.currentTimeMillis)) {
      yield* reconcileThreadWithTriggerRun(threadId, currentRunId, lookup.status === "found" ? lookup.run : null);
    }
  }

  const requestedModel = resolveThreadModelRequest(thread, input);
  const auth = yield* WorkOSSession.use((session) => session.requireAuth);
  const keys = yield* readHarnessKeys(auth.user.id);
  const withKeys = providersWithKeys(keys);
  const provider = requestedModel.provider ?? withKeys[0];
  if (!provider || !withKeys.includes(provider)) {
    return yield* new ApiError({
      status: 409,
      code: "HARNESS_KEY_MISSING",
      message: provider
        ? `Connect ${PROVIDER_LABELS[provider]} in Settings → Models to run this model.`
        : "Connect a model provider in Settings → Models before sending a prompt.",
    });
  }
  const plan = provider === "openai" ? activeChatGPT(keys) : undefined;
  const model = yield* turnModel(provider, requestedModel.provider === provider ? requestedModel : {}, auth.user.id, plan?.id);

  const parentThreadId = thread.parentThreadId;
  const machineThreadId = machineOwnerId(thread);
  const requestedAssistantMessageId = nanoid();
  const [machine, pullRequestCi] = yield* Effect.gen(function* () {
    const machineThread = machineThreadId
      ? (yield* loadThread({ projectId, threadId: machineThreadId })).thread
      : thread;
    return yield* Effect.all([
      prepareThreadMachine(project, machineThread),
      loadThreadPullRequestCiContext({ project, thread: machineThread }),
    ], { concurrency: "unbounded" });
  });

  const userMessage = input.message;
  const persistenceGrant = yield* createAgentPersistenceGrant;
  const startedAt = yield* Clock.currentTimeMillis;
  const reservation = yield* convex.mutation(api.messages.createTurn, {
    projectId,
    threadId,
    userMessage: { messageId: userMessage.id, parts: userMessage.parts, metadata: userMessage.metadata },
    assistantMessageId: requestedAssistantMessageId,
    agentPersistenceTokenHash: persistenceGrant.tokenHash,
    automatic: input.automatic,
  }).pipe(Effect.catchTag("ConvexCallError", turnConflict));
  if (typeof reservation !== "string") return yield* existingTurn(params, reservation.assistantMessageId);
  const assistantMessageId = reservation;
  const [idempotencyKey, reserved, [promptMessage]] = yield* Effect.all([
    triggerCall(() => idempotencyKeys.create(["agent", threadId, assistantMessageId], { scope: "global" })),
    convex.query(api.threads.get, { threadId }),
    refreshR2FileUrlsForMessages([userMessage]),
  ], { concurrency: "unbounded" });
  const [pilot, mainThreadNote, gitConventionsNote] = yield* Effect.all([
    loadPilotRunContext(reserved ?? thread),
    parentThreadId ? mainThreadExchange(parentThreadId) : Effect.succeed(undefined),
    Effect.map(userGitConventions, agentGitConventionsNote),
  ], { concurrency: "unbounded" });
  const started = yield* triggerCall(() => tasks.trigger<typeof agentTask>(
    AGENT_TASK_ID,
    {
      options: {
        ...buildThreadRunContext({
          project,
          pullRequestCi,
          pilot,
          ...machine,
          thread: machineThreadId ? reserved ?? thread : machine.thread,
          sideThread: Boolean(parentThreadId),
        }),
        userMessageId: userMessage.id,
        assistantMessageId,
        persistenceToken: persistenceGrant.token,
        userId: auth.user.id,
        ...(auth.organizationId ? { organizationId: auth.organizationId } : {}),
        startedAt,
        model,
        repository: project.repoFullName,
        sideThread: Boolean(parentThreadId),
        ...(mainThreadNote ? { mainThreadNote } : {}),
        ...(gitConventionsNote ? { gitConventionsNote } : {}),
      },
      prompt: {
        text: promptText(promptMessage ?? userMessage),
        files: promptFiles(userMessage, promptMessage),
      },
    },
    {
      idempotencyKey,
      idempotencyKeyTTL: AGENT_IDEMPOTENCY_KEY_TTL,
      tags: agentRunTags(params),
      metadata: { projectId, threadId, userMessageId: userMessage.id, assistantMessageId },
    },
  ));

  yield* convex.mutation(api.threads.markRunStarted, { threadId, runId: started.id, assistantMessageId }).pipe(
    Effect.catch((error) => Effect.logWarning("The run launched but could not be marked started; the worker marks it when it begins", error)),
  );
  return { runId: started.id, assistantMessageId };
});

const MAX_MAIN_THREAD_NOTE_CHARS = 2_000;

const turnModel = Effect.fn("turnModel")(function* (
  provider: AgentProvider,
  requested: { readonly model?: string | undefined; readonly reasoningEffort?: string | undefined },
  userId: string,
  chatGPTSessionId: string | undefined,
) {
  const catalog = chatGPTSessionId
    ? { openai: yield* chatGPTModels(userId, chatGPTSessionId).pipe(
        Effect.catchTag("ChatGPTError", ({ message }) => Effect.fail(new ApiError({ status: 409, code: "CHATGPT_UNAVAILABLE", message }))),
      ) }
    : Option.getOrUndefined(yield* Effect.option(modelCatalog));
  const entry = catalogModel(catalog, provider, requested.model) ?? catalogModel(catalog, provider, undefined);
  const modelId = catalog ? entry?.id : requested.model;
  if (!modelId) {
    return yield* new ApiError({ status: 503, code: "MODEL_CATALOG_UNAVAILABLE", message: "Could not load the model list. Try again in a moment." });
  }
  const reasoningEffort = selectAgentReasoningEffort(entry, requested.reasoningEffort);
  return { provider, modelId, ...(chatGPTSessionId ? { chatGPTSessionId } : {}), ...(reasoningEffort ? { reasoningEffort } : {}) } satisfies TurnModel;
});

const mainThreadExchange = Effect.fnUntraced(function* (parentThreadId: string) {
  const rows = yield* ConvexServer.use((convex) => convex.action(api.messages.listRecent, { threadId: parentThreadId, limit: 2 })).pipe(
    Effect.catch((error) => Effect.as(Effect.logWarning("Could not read the main thread for a side thread", error), [])),
  );
  if (rows.length === 0) return undefined;
  const latest = crewTranscript(rows).slice(0, MAX_MAIN_THREAD_NOTE_CHARS);
  return `The main thread's latest exchange:\n${latest}\nUse thread_read with the main thread's ID ${parentThreadId} to read more of it.`;
});

function promptText(message: UIMessage) {
  return message.parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n\n");
}

function promptFiles(sent: UIMessage, signed: UIMessage | undefined) {
  return sent.parts.flatMap((part, index) => {
    const url = r2KeyOf(part) ? signed?.parts[index] : undefined;
    return part.type === "file" && url?.type === "file"
      ? [{ url: url.url, mediaType: part.mediaType, ...(part.filename ? { filename: part.filename } : {}) }]
      : [];
  });
}
