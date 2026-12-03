import "@tanstack/react-start/server-only";

import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
import { isReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";
import { r2KeyOf, stripAutoprMetadata } from "@autopr/shared/prompt-file-part";
import { harnessConversationKey } from "@autopr/backend/convex/lib/threadMachine";
import { idempotencyKeys, tasks } from "@trigger.dev/sdk";
import type { UIMessage } from "ai";
import { ConvexError } from "convex/values";
import { Clock, Effect, Option, Schema } from "effect";
import { nanoid } from "nanoid";

import { createAgentPersistenceGrant } from "#/lib/agent-persistence";
import { ApiError, loadThread } from "#/lib/api-route-server";
import { harnessesWithKeys, readHarnessKeys, requireHarnessKey } from "#/lib/harness-keys-server";
import { crewTranscript, formatRoster } from "#/lib/pilot-report";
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
  params: ThreadParams,
  input: AgentTurnInput,
) {
  const { projectId, threadId } = params;
  const convex = yield* ConvexServer;

  const { project, thread } = yield* loadThread(params);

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

  const parentThreadId = thread.parentThreadId;
  const requestedAssistantMessageId = nanoid();
  const [machine, pullRequestCi] = yield* Effect.gen(function* () {
    const machineThread = parentThreadId
      ? (yield* loadThread({ projectId, threadId: parentThreadId })).thread
      : thread;
    return yield* Effect.all([
      prepareThreadMachine(project, machineThread),
      loadThreadPullRequestCiContext({ project, thread: machineThread }),
    ], { concurrency: "unbounded" });
  });

  const userMessage = input.message;
  const persistenceGrant = yield* createAgentPersistenceGrant;
  const [assistantMessageId, [promptMessage], startedAt] = yield* Effect.all([
    convex.mutation(api.messages.createTurn, {
      projectId,
      threadId,
      userMessage: { messageId: userMessage.id, parts: userMessage.parts, metadata: userMessage.metadata },
      assistantMessageId: requestedAssistantMessageId,
      agentPersistenceTokenHash: persistenceGrant.tokenHash,
      automatic: input.automatic,
    }).pipe(Effect.mapError(turnConflict)),
    refreshR2FileUrlsForMessages([userMessage]),
    Clock.currentTimeMillis,
  ], { concurrency: "unbounded" });
  const idempotencyKey = yield* triggerCall(() => idempotencyKeys.create(["agent", threadId, assistantMessageId], { scope: "global" }));
  const reserved = yield* convex.query(api.threads.get, { threadId });
  const current = reserved ?? thread;
  const conversationId = current.conversationKey === harnessConversationKey(harness, machine.sandbox.sandboxId)
    ? current.conversationId
    : undefined;
  const [pilot, historyNote] = yield* Effect.all([
    loadPilotRunContext(reserved ?? thread),
    conversationId ? Effect.succeed(undefined) : newConversationNote(threadId, parentThreadId, [userMessage.id, assistantMessageId]),
  ], { concurrency: "unbounded" });
  const mcpUrl = autoprMcpUrl();
  const started = yield* triggerCall(() => tasks.trigger<typeof agentTask>(
    AGENT_TASK_ID,
    {
      options: {
        ...buildThreadRunContext({
          project,
          pullRequestCi,
          pilot,
          ...machine,
          thread: parentThreadId ? thread : machine.thread,
        }),
        assistantMessageId,
        persistenceToken: persistenceGrant.token,
        userId: auth.user.id,
        startedAt,
        harness: {
          provider: harness,
          ...(requestedModel.provider === harness && requestedModel.model ? { model: requestedModel.model } : {}),
          ...(requestedModel.provider === harness && isReasoningEffort(requestedModel.reasoningEffort)
            ? { reasoningEffort: requestedModel.reasoningEffort }
            : {}),
        },
        ...(conversationId ? { conversationId } : {}),
        repository: project.repoFullName,
        sideThread: Boolean(parentThreadId),
        ...(mcpUrl ? { mcpUrl } : {}),
        ...(historyNote ? { historyNote } : {}),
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

const MAX_HISTORY_NOTE_CHARS = 2_000;

const newConversationNote = Effect.fnUntraced(function* (threadId: string, parentThreadId: string | undefined, current: readonly string[]) {
  const rows = yield* ConvexServer.use((convex) => convex.action(api.messages.listByThreadHydrated, { threadId: parentThreadId ?? threadId })).pipe(
    Effect.map((messages) => messages.filter((message) => !current.includes(message.messageId))),
    Effect.catch((error) => Effect.as(Effect.logWarning("Could not summarize the thread for a new conversation", error), [])),
  );
  if (rows.length === 0) return undefined;
  const latest = crewTranscript(rows, 2).slice(0, MAX_HISTORY_NOTE_CHARS);
  return parentThreadId
    ? `The main thread's latest exchange:\n${latest}\nUse the autopr thread_read tool to read more of the main thread.`
    : `This conversation is new on this machine, but the thread has ${rows.length} earlier messages. The latest:\n${latest}\nUse the autopr thread_read tool to read the rest when it matters.`;
});

function autoprMcpUrl() {
  const production = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  const base = process.env.AUTOPR_APP_URL?.trim() || (production ? `https://${production}` : undefined);
  return base ? `${base.replace(/\/+$/, "")}/api/mcp` : undefined;
}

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
