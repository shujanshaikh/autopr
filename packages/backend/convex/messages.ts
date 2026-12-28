import { replaySuffix } from "@autopr/agent/conversation";
import { pilotMessageOf } from "@autopr/shared/pilot";
import { MAX_SUBAGENT_REPORT_TURNS, subagentMessageOf } from "@autopr/shared/subagent";
import { activeRun, isThreadBusy, queuedRun } from "@autopr/shared/thread-run";
import { isThreadSettled } from "@autopr/shared/thread-settled";
import { assistantPieces, type AssistantPieceRequest, type AssistantSaveResult } from "@autopr/shared/assistant-pieces";
import { COMPACTION_PART, stripClientProviderMetadata } from "@autopr/shared/assistant-parts";
import { deferMachineToolContent, machineToolContent } from "@autopr/shared/deferred-tool-content";
import { modelCostTotals } from "@autopr/shared/assistant-message-metadata";
import { firstUserMessageForTitle } from "@autopr/shared/thread-title";
import { paginationOptsValidator } from "convex/server";
import { ConvexError, v } from "convex/values";
import { isToolUIPart, type UIMessage } from "ai";
import { Clock, Effect, Schema, Semaphore, Stream, Struct } from "effect";
import { HttpClient, type HttpClientResponse } from "effect/http";

import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { action, type DatabaseReader, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { runMutation, runQuery, type ActionContext } from "./lib/action";
import {
  hashAgentPersistenceToken,
  requireAgentPersistenceGrant,
  sha256Hex,
} from "./lib/agentPersistence";
import { recordAgentRunMetrics } from "./lib/agentMetrics";
import { assistantPieceObjectKey, assistantPieceObjectKeys, fitsToolIndex, planAssistantSave, toolCallHash } from "./lib/assistantPieces";
import { crewMemberActive, crewOf, MAX_CREW_THREADS, pilotPaused } from "./lib/pilot";
import { machineThread } from "./lib/agentRun";
import { findOwnedProject, findOwnedThread, findOwnedThreads, requireOwnedProject, requireOwnedThread } from "./lib/auth";
import { isCurrentWakeClaim } from "./lib/autopilot";
import { deletionsOf } from "./lib/deletions";
import { ClientError, type ConvexFailure } from "./lib/errors";
import {
  currentIdentity,
  currentUserId,
  dbRead,
  dbWrite,
  type QueryContext,
  runMutationHandler,
  runQueryHandler,
} from "./lib/functions";
import { isGitLeaseActive } from "./lib/gitWorkflow";
import { partsSharedWithForks } from "./lib/threadFork";
import { requireThreadMachineAvailable } from "./lib/threadMachine";
import { agentRunMetricValidator, type AgentRunMetric } from "./lib/modelScorecard";
import { cacheableR2Url, type R2Error, R2Storage, safeObjectKeySegment, uploadedImageKey } from "./lib/r2";
import { runDefaultAction } from "./lib/runtime";
import { pendingSubagentReports } from "./lib/subagent";

const ASSISTANT_PARTS_CONTENT_TYPE = "application/json; charset=utf-8";
const ASSISTANT_PARTS_URL_EXPIRES_IN_SECONDS = 60;

type MessageDoc = Doc<"messages">;
type HydratedMessageDoc = Omit<MessageDoc, "partsToolCallHashes"> & {
  parts: UIMessage["parts"];
};

const assistantPieceRequestValidator = v.object({
  messageId: v.string(),
  piece: v.string(),
});

const decodeAssistantParts = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.Unknown)));

class AssistantPartsBlobError extends Schema.TaggedError<AssistantPartsBlobError>()("AssistantPartsBlobError", {
  key: Schema.String,
  problem: Schema.Literals(["not_found", "hash_mismatch"]),
  status: Schema.optional(Schema.Number),
}) {
  override get message() {
    return `Assistant parts blob ${this.key}: ${this.problem}${this.status === undefined ? "" : ` (${this.status})`}`;
  }
}

function assistantPartsUnavailable(): UIMessage["parts"] {
  return [{
    type: "text",
    text: "Assistant response content is unavailable because its stored parts could not be loaded.",
  }] as UIMessage["parts"];
}

function fallbackAssistantParts(message: MessageDoc): UIMessage["parts"] {
  return [...assistantPartsUnavailable(), ...message.parts as UIMessage["parts"]];
}

const requireMessageAccess = Effect.fnUntraced(function* (threadId: string, authorId: string) {
  const thread = yield* requireOwnedThread(threadId, authorId);
  yield* requireOwnedProject(thread.projectId, authorId);
  return thread;
});

const findMessageAccess = Effect.fnUntraced(function* (threadId: string, authorId: string) {
  const thread = yield* findOwnedThread(threadId, authorId);
  return thread && (yield* findOwnedProject(thread.projectId, authorId)) ? thread : null;
});

const getOwnedR2Url = Effect.fnUntraced(function* (authorId: string, key: string) {
  const upload = yield* dbRead((db) => db.query("uploadedImages").withIndex("by_key", (q) => q.eq("key", key)).unique());

  if (!upload || upload.authorId !== authorId) {
    return null;
  }

  return yield* cacheableR2Url(key);
});

export const getOwnedR2UrlsInternal = internalQuery({
  args: {
    authorId: v.string(),
    keys: v.array(v.string()),
  },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const uniqueKeys = Array.from(new Set(args.keys));
    const entries = yield* Effect.forEach(
      uniqueKeys,
      (key) => Effect.map(getOwnedR2Url(args.authorId, key), (url) => ({ key, url })),
      { concurrency: "unbounded" },
    );
    return entries.flatMap(({ key, url }) => url === null ? [] : [{ key, url }]);
  })),
});

function collectR2FilePartKeys(partsList: ReadonlyArray<UIMessage["parts"]>) {
  const keys = new Set<string>();
  for (const parts of partsList) {
    for (const part of parts) {
      if (part.type !== "file") continue;
      const key = uploadedImageKey(part);
      if (key) keys.add(key);
    }
  }
  return Array.from(keys);
}

function applyR2FilePartUrls(parts: UIMessage["parts"], urls: ReadonlyMap<string, string>): UIMessage["parts"] {
  return parts.map((part) => {
    if (part.type !== "file") return part;
    const key = uploadedImageKey(part);
    const url = key ? urls.get(key) : undefined;
    return url ? { ...part, url } : part;
  });
}

const refreshR2FilePartUrls = (authorId: string, parts: UIMessage["parts"]) =>
  Effect.forEach(parts, Effect.fnUntraced(function* (part): Effect.fn.Return<UIMessage["parts"][number], ConvexFailure, QueryContext> {
    const key = uploadedImageKey(part);

    if (!key || part.type !== "file") {
      return part;
    }

    const url = yield* getOwnedR2Url(authorId, key);

    return url ? { ...part, url } : part;
  }), { concurrency: "unbounded" });

const loadOwnedR2Urls = Effect.fnUntraced(function* (authorId: string, partsList: ReadonlyArray<UIMessage["parts"]>) {
  const keys = collectR2FilePartKeys(partsList);
  if (keys.length === 0) return new Map<string, string>();
  const urls: Array<{ key: string; url: string }> = yield* runQuery(internal.messages.getOwnedR2UrlsInternal, { authorId, keys });
  return new Map(urls.map(({ key, url }) => [key, url]));
});

const refreshR2FilePartUrlsFromAction = Effect.fnUntraced(function* (authorId: string, parts: UIMessage["parts"]) {
  return applyR2FilePartUrls(parts, yield* loadOwnedR2Urls(authorId, [parts]));
});

const latestUserMessage = (threadId: string) => dbRead((db) => db
  .query("messages")
  .withIndex("by_thread_role_created", (q) => q.eq("threadId", threadId).eq("role", "user"))
  .order("desc")
  .first());

const withFreshFileUrls = (authorId: string, messages: MessageDoc[]) =>
  Effect.forEach(messages, (message) =>
    Effect.map(refreshR2FilePartUrls(authorId, message.parts), (parts) => ({
      messageId: message.messageId,
      role: message.role,
      parts: parts.map(stripClientProviderMetadata),
      partsPieces: message.partsPieces,
      partsOpenPiece: message.partsOpenPiece,
      metadata: message.metadata,
      createdAt: message.createdAt,
      updatedAt: message.updatedAt,
    })), {
    concurrency: "unbounded",
  });

const ownLatestUserMessage = Effect.fnUntraced(function* (threadId: string) {
  const identity = yield* currentIdentity;
  if (!identity) return null;
  const [isDeleted, message] = yield* Effect.all([deletionsOf(identity.subject), latestUserMessage(threadId)], { concurrency: "unbounded" });
  return message?.authorId === identity.subject && !isDeleted(message) ? message : null;
});

const messagesBefore = (db: DatabaseReader, latestUser: MessageDoc) => db
  .query("messages")
  .withIndex("by_thread_created", (q) => q.eq("threadId", latestUser.threadId).lt("createdAt", latestUser.createdAt));

export const listEarlierTurns = query({
  args: {
    threadId: v.string(),
  },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const latestUser = yield* ownLatestUserMessage(args.threadId);
    if (!latestUser) return [];

    const messages = yield* dbRead((db) => messagesBefore(db, latestUser).collect());
    return yield* withFreshFileUrls(latestUser.authorId, messages);
  })),
});

export const pageEarlierTurns = query({
  args: {
    threadId: v.string(),
    paginationOpts: paginationOptsValidator,
  },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const latestUser = yield* ownLatestUserMessage(args.threadId);
    if (!latestUser) return { page: [], isDone: true, continueCursor: "" };

    const result = yield* dbRead((db) => messagesBefore(db, latestUser).order("desc").paginate(args.paginationOpts));
    return { ...result, page: yield* withFreshFileUrls(latestUser.authorId, result.page) };
  })),
});

export const earlierTurnsCost = query({
  args: {
    threadId: v.string(),
    since: v.optional(v.number()),
  },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const latestUser = yield* ownLatestUserMessage(args.threadId);
    if (!latestUser) return modelCostTotals([]);
    const since = args.since ?? (yield* requireOwnedThread(args.threadId, latestUser.authorId)).createdAt;
    const earlier = yield* dbRead((db) => messagesBefore(db, latestUser).collect());
    return modelCostTotals(earlier.filter((message) => message.createdAt >= since));
  })),
});

export const listLatestTurn = query({
  args: {
    threadId: v.string(),
  },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const identity = yield* currentIdentity;
    if (!identity || !(yield* findMessageAccess(args.threadId, identity.subject))) {
      return [];
    }

    const latestUser = yield* latestUserMessage(args.threadId);
    const messages = yield* dbRead((db) => db
      .query("messages")
      .withIndex("by_thread_created", (q) => latestUser
        ? q.eq("threadId", args.threadId).gte("createdAt", latestUser.createdAt)
        : q.eq("threadId", args.threadId))
      .collect());

    return yield* withFreshFileUrls(identity.subject, messages);
  })),
});

export const getFirstUserMessageForTitle = query({
  args: {
    threadId: v.string(),
  },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const identity = yield* currentIdentity;
    if (!identity) return null;

    yield* requireMessageAccess(args.threadId, identity.subject);

    return yield* dbRead(async (db) => {
      const messages = db
        .query("messages")
        .withIndex("by_thread_role_created", (q) => q.eq("threadId", args.threadId).eq("role", "user"))
        .order("asc");

      for await (const message of messages) {
        const text = firstUserMessageForTitle([message]);
        if (text) return text;
      }

      return null;
    });
  })),
});

const MAX_RECENT_MESSAGES = 20;

const withoutToolIndex = (message: MessageDoc) => Struct.omit(message, ["partsToolCallHashes"]);

export const listRecentInternal = internalQuery({
  args: { authorId: v.string(), threadId: v.string(), limit: v.number() },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    if (!(yield* findMessageAccess(args.threadId, args.authorId))) return [];
    const latest = yield* dbRead((db) => db
      .query("messages")
      .withIndex("by_thread", (q) => q.eq("threadId", args.threadId))
      .order("desc")
      .take(Math.min(MAX_RECENT_MESSAGES, Math.max(1, Math.floor(args.limit)))));
    return latest.reverse().map(withoutToolIndex);
  })),
});

export const listAssistantPieceMessagesForHydrationInternal = internalQuery({
  args: {
    authorId: v.string(),
    threadId: v.string(),
    messageIds: v.array(v.string()),
  },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    if (!(yield* findMessageAccess(args.threadId, args.authorId))) {
      return null;
    }

    const messages = yield* Effect.forEach(new Set(args.messageIds), (messageId) => dbRead((db) => db
      .query("messages")
      .withIndex("by_thread_message_id", (q) => q.eq("threadId", args.threadId).eq("messageId", messageId))
      .collect()), { concurrency: "unbounded" });

    return messages.flat().filter((message) => message.role === "assistant" && message.authorId === args.authorId);
  })),
});

type RequestedPiece = { key: string; piece: string; response: HttpClientResponse.HttpClientResponse };

const requestAssistantPiece = Effect.fnUntraced(function* (message: MessageDoc, piece: string) {
  const key = assistantPieceObjectKey(message, piece);
  const url = yield* R2Storage.use((storage) => storage.url(key, ASSISTANT_PARTS_URL_EXPIRES_IN_SECONDS));
  return { key, piece, response: yield* HttpClient.get(url) };
});

const openAssistantPiece = Effect.fnUntraced(function* ({ key, piece, response }: RequestedPiece) {
  if (response.status < 200 || response.status >= 300) {
    return yield* new AssistantPartsBlobError({ key, problem: "not_found", status: response.status });
  }

  const bytes = new Uint8Array(yield* response.arrayBuffer);
  if ((yield* sha256Hex(bytes)) !== piece) {
    return yield* new AssistantPartsBlobError({ key, problem: "hash_mismatch" });
  }

  return (yield* decodeAssistantParts(new TextDecoder().decode(bytes))) as UIMessage["parts"];
});

const readAssistantPiece = (message: MessageDoc, piece: string) =>
  Effect.flatMap(requestAssistantPiece(message, piece), openAssistantPiece);

const MAX_HISTORY_PIECES_AT_ONCE = 200;

const readHistory = (messages: readonly MessageDoc[], continuedMessageId?: string) =>
  Stream.unwrap(Effect.map(Semaphore.make(MAX_HISTORY_PIECES_AT_ONCE), (room) => Stream.fromIterable(messages).pipe(
    Stream.mapEffect((message) => {
      const pieces = assistantPieces(message);
      const size = Math.min(pieces.length, MAX_HISTORY_PIECES_AT_ONCE);
      return Effect.as(room.take(size), { message, pieces, size });
    }),
    Stream.mapEffect(({ message, pieces, size }) =>
      Effect.forEach(pieces, (piece) => requestAssistantPiece(message, piece), { concurrency: "unbounded" }).pipe(
        Effect.exit,
        Effect.map((requested) => ({ message, size, requested })),
      ), { concurrency: "unbounded" }),
    Stream.mapEffect(({ message, size, requested }) => {
      const opened = Effect.flatMap(requested, (pieces) => Effect.forEach(pieces, openAssistantPiece, { concurrency: "unbounded" })).pipe(
        Effect.map((loaded): UIMessage["parts"] => [...loaded.flat(), ...message.parts as UIMessage["parts"]]),
      );
      const parts = message.messageId === continuedMessageId ? opened : opened.pipe(
        Effect.catch((error) =>
          Effect.logWarning("Failed to hydrate assistant message parts").pipe(
            Effect.annotateLogs({ messageId: message.messageId, error: error.message }),
            Effect.as(fallbackAssistantParts(message)),
          )),
      );
      return parts.pipe(
        Effect.tap(room.release(size)),
        Effect.map((parts) => ({ message, parts })),
      );
    }),
  )));

const MAX_AGENT_HISTORY_MESSAGES = 50;
const MAX_AGENT_HISTORY_SKIP = 200;

const agentHistoryArgs = {
  threadId: v.string(),
  assistantMessageId: v.string(),
  targetThreadId: v.optional(v.string()),
  limit: v.number(),
  skip: v.optional(v.number()),
};

export const listThreadForAgentInternal = internalQuery({
  args: { ...agentHistoryArgs, tokenHash: v.string() },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const { thread } = yield* requireAgentPersistenceGrant(args);
    if (activeRun(thread)?.assistantMessageId !== args.assistantMessageId) return null;
    const machine = yield* machineThread(thread);
    const target = args.targetThreadId && args.targetThreadId !== thread.threadId
      ? yield* findOwnedThread(args.targetThreadId, thread.authorId)
      : thread;
    const reachable = target
      && (target.threadId === thread.threadId || target.threadId === machine.threadId || target.parentThreadId === machine.threadId);
    if (!target || !reachable) return null;
    const limit = Math.min(MAX_AGENT_HISTORY_MESSAGES, Math.max(1, Math.floor(args.limit)));
    const skip = Math.min(MAX_AGENT_HISTORY_SKIP, Math.max(0, Math.floor(args.skip ?? 0)));
    const latest = yield* dbRead((db) => db
      .query("messages")
      .withIndex("by_thread", (q) => q.eq("threadId", target.threadId))
      .order("desc")
      .take(skip + limit + 1));
    return {
      authorId: thread.authorId,
      threadId: target.threadId,
      title: target.title,
      messages: latest.slice(skip, skip + limit).reverse().map(withoutToolIndex),
      older: latest.length > skip + limit,
    };
  })),
});

function spokenParts(parts: UIMessage["parts"]): UIMessage["parts"] {
  return parts.flatMap((part): UIMessage["parts"] => {
    if (part.type === "text" || part.type === "file") return [stripClientProviderMetadata(part)];
    return isToolUIPart(part) ? [{ type: part.type, toolCallId: part.toolCallId, state: part.state } as UIMessage["parts"][number]] : [];
  });
}

function replayParts(parts: UIMessage["parts"]): UIMessage["parts"] {
  return parts.filter((part) => part.type === "text" || part.type === "file" || part.type === "step-start" || part.type === COMPACTION_PART);
}

const MAX_REPLAYED_CHARS = 4_000_000;
const MAX_REPLAYED_CHARS_BEFORE_SUMMARY = 400_000;

export function replayWithinBudget(left: number, parts: UIMessage["parts"]): readonly [left: number, parts: UIMessage["parts"]] {
  const whole = parts.filter((part) => part.type !== "reasoning");
  const size = JSON.stringify(whole).length;
  const after = size > left ? 0 : left - size;
  const summarized = parts.some((part) => part.type === COMPACTION_PART);
  return [summarized ? Math.min(after, MAX_REPLAYED_CHARS_BEFORE_SUMMARY) : after, size > left ? replayParts(parts) : whole];
}

type AgentHistory = { threadId: string; title: string; older: boolean; messages: HydratedMessageDoc[] };

export const listThreadFromAgent = action({
  args: { ...agentHistoryArgs, persistenceToken: v.string(), replay: v.optional(v.boolean()) },
  handler: (ctx, { persistenceToken, replay, ...args }): Promise<(AgentHistory & { supportsLiveToolContent: true }) | null> =>
    runDefaultAction(ctx, Effect.gen(function* () {
      const tokenHash = yield* hashAgentPersistenceToken(persistenceToken);
      const found: (Omit<AgentHistory, "messages"> & { authorId: string; messages: MessageDoc[] }) | null = yield* runQuery(
        internal.messages.listThreadForAgentInternal,
        { ...args, tokenHash },
      );
      if (!found) return null;
      const newestFirst = yield* readHistory([...found.messages].reverse(), replay ? args.assistantMessageId : undefined).pipe(
        Stream.mapAccum(() => ({ left: MAX_REPLAYED_CHARS, needed: Infinity }), (state, { message, parts }) => {
          const current = message.messageId === args.assistantMessageId;
          if (!replay) return [state, [{ message, parts: current ? parts : spokenParts(parts), done: false }]] as const;
          const [left, kept] = replayWithinBudget(state.left, parts);
          const suffix = replaySuffix(state.needed, message.role, current ? parts : kept);
          return [{ left, needed: suffix.needed }, [{ message, parts: current ? parts : suffix.parts, done: suffix.needed === 0 }]] as const;
        }),
        Stream.takeUntil((row) => row.done),
        Stream.runCollect,
      );
      const urls = yield* loadOwnedR2Urls(found.authorId, newestFirst.map((row) => row.parts));
      return {
        threadId: found.threadId,
        title: found.title,
        older: found.older,
        supportsLiveToolContent: true as const,
        messages: newestFirst.reverse().map(({ message, parts }): HydratedMessageDoc => ({ ...message, parts: applyR2FilePartUrls(parts, urls) })),
      };
    })),
});

export const listRecent = action({
  args: { threadId: v.string(), limit: v.number() },
  handler: (ctx, args): Promise<HydratedMessageDoc[]> => runDefaultAction(ctx, Effect.gen(function* () {
    const identity = yield* currentIdentity;
    if (!identity) return [];
    const messages: MessageDoc[] = yield* runQuery(internal.messages.listRecentInternal, { authorId: identity.subject, ...args });
    const parts = yield* readHistory(messages).pipe(Stream.map((row) => spokenParts(row.parts)), Stream.runCollect);
    const urls = yield* loadOwnedR2Urls(identity.subject, parts);
    return messages.map((message, index): HydratedMessageDoc => ({ ...message, parts: applyR2FilePartUrls(parts[index]!, urls) }));
  })),
});

export const hydrateAssistantParts = action({
  args: {
    threadId: v.string(),
    pieces: v.array(assistantPieceRequestValidator),
    deferToolContent: v.optional(v.boolean()),
  },
  handler: (ctx, args): Promise<Array<AssistantPieceRequest & { parts: UIMessage["parts"]; unavailable?: boolean }>> =>
    runDefaultAction(ctx, Effect.gen(function* () {
      const identity = yield* currentIdentity;
      if (!identity || args.pieces.length === 0) return [];

      const messages: MessageDoc[] | null = yield* runQuery(
        internal.messages.listAssistantPieceMessagesForHydrationInternal,
        {
          authorId: identity.subject,
          threadId: args.threadId,
          messageIds: Array.from(new Set(args.pieces.map((request) => request.messageId))),
        },
      );
      if (!messages) return [];

      const messagesById = new Map(messages.map((message) => [message.messageId, message]));
      return yield* Effect.forEach(args.pieces, Effect.fnUntraced(function* (request) {
        const message = messagesById.get(request.messageId);
        if (!message || !assistantPieces(message).includes(request.piece)) {
          return { ...request, parts: assistantPartsUnavailable(), unavailable: true };
        }

        const source = { threadId: args.threadId, messageId: request.messageId, piece: request.piece };
        const loaded = yield* readAssistantPiece(message, request.piece).pipe(
          Effect.map((parts) => ({
            parts: parts.map((part) => {
              const clientPart = stripClientProviderMetadata(part);
              return args.deferToolContent ? deferMachineToolContent(clientPart, source) : clientPart;
            }),
            unavailable: false,
          })),
          Effect.catch((error) => Effect.logWarning("Failed to hydrate an assistant message piece").pipe(
            Effect.annotateLogs({ messageId: request.messageId, error: error.message }),
            Effect.as({ parts: assistantPartsUnavailable(), unavailable: true }),
          )),
        );
        return {
          ...request,
          parts: yield* refreshR2FilePartUrlsFromAction(identity.subject, loaded.parts),
          unavailable: loaded.unavailable,
        };
      }), { concurrency: "unbounded" });
    })),
});

const findToolContentInPieces = Effect.fnUntraced(function* (message: MessageDoc, toolCallId: string) {
  const pieces = assistantPieces(message);
  const hash = toolCallHash(toolCallId);
  for (let index = pieces.length - 1; index >= 0; index -= 1) {
    if (message.partsToolCallHashes?.[index]?.includes(hash) === false) continue;
    const parts = yield* readAssistantPiece(message, pieces[index]!).pipe(
      Effect.catchTag("AssistantPartsBlobError", (error) =>
        error.problem === "not_found" ? Effect.succeed(undefined) : Effect.fail(error)),
    );
    if (!parts) continue;
    const found = machineToolContent(parts, toolCallId);
    if (found !== undefined) return found;
  }
  return null;
});

export const readMessageToolContent = Effect.fnUntraced(function* (
  message: MessageDoc,
  toolCallId: string,
  piece?: string,
) {
  if (piece !== undefined && assistantPieces(message).includes(piece)) {
    const parts = yield* readAssistantPiece(message, piece);
    return machineToolContent(parts, toolCallId) ?? null;
  }

  const inline = machineToolContent(message.parts as UIMessage["parts"], toolCallId);
  if (inline !== undefined) return inline;

  return yield* findToolContentInPieces(message, toolCallId);
});

export const loadToolContent = action({
  args: {
    threadId: v.string(),
    messageId: v.string(),
    piece: v.optional(v.string()),
    toolCallId: v.string(),
  },
  handler: (ctx, args): Promise<string | null> =>
    runDefaultAction(ctx, Effect.gen(function* () {
      const identity = yield* currentIdentity;
      if (!identity) return null;

      const messages: MessageDoc[] | null = yield* runQuery(
        internal.messages.listAssistantPieceMessagesForHydrationInternal,
        { authorId: identity.subject, threadId: args.threadId, messageIds: [args.messageId] },
      );
      const message = messages?.[0];
      if (!message) return null;

      return yield* readMessageToolContent(message, args.toolCallId, args.piece);
    })),
});

const RUN_RESERVATION_MS = 60_000;

export const createTurn = mutation({
  args: {
    projectId: v.string(),
    threadId: v.string(),
    userMessage: v.object({
      messageId: v.string(),
      parts: v.array(v.any()),
      metadata: v.optional(v.any()),
    }),
    assistantMessageId: v.string(),
    agentPersistenceTokenHash: v.optional(v.string()),
    automatic: v.optional(v.object({ wakeKey: v.string(), wakeGeneration: v.optional(v.number()), feedbackCursor: v.optional(v.string()) })),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const thread = yield* requireMessageAccess(args.threadId, authorId);

    if (thread.projectId !== args.projectId) {
      return yield* new ClientError({ code: "UNAUTHORIZED" });
    }

    const existingUser = (yield* dbRead((db) => db
      .query("messages")
      .withIndex("by_thread_message_id", (q) =>
        q.eq("threadId", args.threadId).eq("messageId", args.userMessage.messageId),
      )
      .collect()))
      .find((message) => message.role === "user");

    const replayed = existingUser
      ? yield* dbRead((db) => db
          .query("messages")
          .withIndex("by_thread_role_created", (q) =>
            q.eq("threadId", args.threadId).eq("role", "assistant").gte("createdAt", existingUser.createdAt),
          )
          .order("asc")
          .first())
      : null;
    const existingAssistant = replayed
      ?? (yield* dbRead((db) => db
        .query("messages")
        .withIndex("by_thread_message_id", (q) =>
          q.eq("threadId", args.threadId).eq("messageId", args.assistantMessageId),
        )
        .collect()))
        .find((message) => message.role === "assistant");

    const now = yield* Clock.currentTimeMillis;
    if (existingAssistant) {
      const queued = queuedRun(thread);
      if (replayed?.messageId === args.assistantMessageId
        && queued?.assistantMessageId === args.assistantMessageId
        && queued.expiresAt > now
        && args.agentPersistenceTokenHash
        && replayed.agentPersistenceTokenHash === args.agentPersistenceTokenHash) {
        return args.assistantMessageId;
      }
      return yield* Effect.fail(new ConvexError({ code: "AGENT_TURN_EXISTS", assistantMessageId: existingAssistant.messageId }));
    }

    if (isThreadBusy(thread, now)) {
      return yield* new ClientError({ code: "AGENT_RUN_ACTIVE" });
    }
    const machine = yield* machineThread(thread);
    if (isGitLeaseActive(thread, now) || isGitLeaseActive(machine, now)) {
      return yield* new ClientError({ code: "GIT_OPERATION_ACTIVE" });
    }
    yield* requireThreadMachineAvailable(machine);
    const { automatic } = args;
    if (automatic && (!thread.autopilot || !isCurrentWakeClaim(thread.autopilot, automatic.wakeKey, automatic.wakeGeneration))) {
      return yield* new ClientError({ code: "AUTOPILOT_WAKE_STALE" });
    }
    const pilotMetadata = pilotMessageOf(args.userMessage.metadata);
    const pilotMessage = pilotMetadata?.kind;
    const crewReport = pilotMessage === "crew_report";
    if (crewReport && (!thread.pilot || thread.pilot.archivedAt || pilotPaused(thread.pilot))) {
      return yield* new ClientError({ code: "PILOT_WAKE_STALE" });
    }
    if (thread.subagent && !thread.subagent.startedAt) {
      return yield* new ClientError({ code: "SUBAGENT_DRAFT", message: "Start this subagent before you message it." });
    }
    const subagentMessage = subagentMessageOf(args.userMessage.metadata);
    const subagentReports = subagentMessage?.kind === "report" ? subagentMessage.reports : undefined;
    const reportTurns = thread.subagentReportTurns ?? 0;
    if (subagentReports) {
      if (subagentReports.length === 0 || reportTurns >= MAX_SUBAGENT_REPORT_TURNS) {
        return yield* new ClientError({ code: "SUBAGENT_WAKE_STALE" });
      }
      const reportedAt = new Map(subagentReports.map((report) => [report.threadId, report.reportedAt]));
      const matches = [];
      for (const { _id, threadId, subagent } of yield* pendingSubagentReports(thread)) {
        if (subagent && subagent.reportAt === reportedAt.get(threadId)) matches.push({ _id, subagent });
      }
      if (matches.length !== subagentReports.length) {
        return yield* new ClientError({ code: "SUBAGENT_WAKE_STALE" });
      }
      for (const { _id, subagent } of matches) {
        yield* dbWrite((db) => db.patch(_id, { subagent: { ...subagent, reportAt: undefined } }));
      }
    }
    const fromUser = !automatic && !pilotMessage && !subagentMessage;
    if (pilotMessage === "from_pilot" && thread.pilotThreadId && isThreadSettled(thread, now)) {
      const crew = yield* crewOf({ threadId: thread.pilotThreadId, authorId });
      if (crew.filter((member) => crewMemberActive(member, now)).length >= MAX_CREW_THREADS) {
        return yield* new ClientError({
          code: "CREW_FULL",
          message: `The crew already has ${MAX_CREW_THREADS} active threads. Release or archive one before reactivating this thread.`,
        });
      }
    }
    yield* dbWrite((db) => db.insert("messages", {
      threadId: args.threadId,
      projectId: args.projectId,
      authorId,
      messageId: args.userMessage.messageId,
      role: "user",
      parts: args.userMessage.parts,
      metadata: args.userMessage.metadata,
      createdAt: now,
      updatedAt: now,
    }));

    yield* dbWrite((db) => db.insert("messages", {
      threadId: args.threadId,
      projectId: args.projectId,
      authorId,
      messageId: args.assistantMessageId,
      role: "assistant",
      parts: [],
      agentPersistenceTokenHash: args.agentPersistenceTokenHash,
      createdAt: now,
      updatedAt: now,
    }));

    yield* dbWrite((db) => db.patch(thread._id, {
      ...(thread.autopilot
        ? {
            autopilot: automatic
              ? {
                  ...thread.autopilot,
                  automaticAssistantMessageId: args.assistantMessageId,
                  feedbackCursor: automatic.feedbackCursor ?? thread.autopilot.feedbackCursor,
                  updatedAt: now,
                }
              : fromUser
                ? { ...thread.autopilot, automaticTurns: 0, needsUser: undefined, updatedAt: now }
                : thread.autopilot,
          }
        : {}),
      ...(thread.pilot && fromUser ? { pilot: { ...thread.pilot, automaticTurns: 0, archivedAt: undefined } } : {}),
      ...(thread.pilot && crewReport
        ? { pilot: { ...thread.pilot, automaticTurns: thread.pilot.automaticTurns + 1 } }
        : {}),
      ...(subagentReports
        ? { subagentReportTurns: reportTurns + 1 }
        : (fromUser || subagentMessage?.kind === "from_parent") && reportTurns > 0 ? { subagentReportTurns: 0 } : {}),
      run: { status: "queued", assistantMessageId: args.assistantMessageId, expiresAt: now + RUN_RESERVATION_MS },
      updatedAt: now,
      settledOverride: undefined,
      settledAt: undefined,
    }));

    if (crewReport) {
      const reports = pilotMetadata?.reports ?? [];
      const members = yield* findOwnedThreads(reports.map((report) => report.threadId), authorId);
      for (const [index, report] of reports.entries()) {
        const member = members[index];
        if (member?.pilotThreadId === thread.threadId && member.crewReportAt === report.reportedAt) {
          yield* dbWrite((db) => db.patch(member._id, { crewReportAt: undefined }));
        }
      }
    }

    return args.assistantMessageId;
  })),
});

export const getAssistantAgentPatchTargetInternal = internalQuery({
  args: {
    threadId: v.string(),
    assistantMessageId: v.string(),
    tokenHash: v.string(),
  },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const { assistant } = yield* requireAgentPersistenceGrant(args);

    return {
      authorId: assistant.authorId,
    };
  })),
});

export const patchAssistantInternal = internalMutation({
  args: {
    authorId: v.optional(v.string()),
    threadId: v.string(),
    assistantMessageId: v.string(),
    base: v.array(v.string()),
    piece: v.optional(v.string()),
    pieceToolCallHashes: v.optional(v.array(v.number())),
    openPiece: v.optional(v.string()),
    openToolCallHashes: v.optional(v.array(v.number())),
    parts: v.array(v.any()),
    agentPersistenceTokenHash: v.optional(v.string()),
    metadata: v.optional(v.any()),
    metrics: v.optional(v.array(agentRunMetricValidator)),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const grant = args.agentPersistenceTokenHash
      ? yield* requireAgentPersistenceGrant({
          threadId: args.threadId,
          assistantMessageId: args.assistantMessageId,
          tokenHash: args.agentPersistenceTokenHash,
        })
      : undefined;
    const authorId = args.authorId ?? grant?.thread.authorId;
    if (!authorId) return yield* new ClientError({ code: "NOT_FOUND" });
    const thread = grant?.thread ?? (yield* requireMessageAccess(args.threadId, authorId));
    const assistant = grant?.assistant ?? (yield* dbRead((db) => db
      .query("messages")
      .withIndex("by_message_id", (q) => q.eq("messageId", args.assistantMessageId))
      .first()));

    if (
      !assistant ||
      assistant.authorId !== authorId ||
      assistant.threadId !== args.threadId ||
      assistant.role !== "assistant"
    ) {
      return yield* new ClientError({ code: "NOT_FOUND" });
    }
    if (args.base.length > 0 && (assistant.partsPieces ?? []).join() !== args.base.join()) {
      return { status: "conflict" as const };
    }

    const pieces = args.piece ? [...args.base, args.piece] : args.base;
    const toolCallHashes = args.base.map((_, index) => assistant.partsToolCallHashes?.[index] ?? null);
    if (args.piece) toolCallHashes.push(args.pieceToolCallHashes ?? null);
    if (args.openPiece) toolCallHashes.push(args.openToolCallHashes ?? null);
    const stored = {
      partsPieces: pieces.length > 0 ? pieces : undefined,
      partsOpenPiece: args.openPiece,
      partsToolCallHashes: toolCallHashes.length > 0 && fitsToolIndex(toolCallHashes) ? toolCallHashes : undefined,
    };
    const kept = new Set(assistantPieceObjectKeys({ ...assistant, ...stored }));
    const replacedKeys = assistantPieceObjectKeys(assistant).filter((key) => !kept.has(key));
    const removedKeys = replacedKeys.length > 0 && (yield* partsSharedWithForks(assistant)) ? [] : replacedKeys;
    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(assistant._id, {
      ...stored,
      parts: args.parts,
      metadata: args.metadata,
      updatedAt: now,
    }));

    if (!activeRun(thread)) {
      yield* dbWrite((db) => db.patch(thread._id, { updatedAt: now }));
    }
    if (args.agentPersistenceTokenHash && args.metrics) {
      yield* recordAgentRunMetrics(thread, args.assistantMessageId, args.metrics);
    }

    return {
      status: "saved" as const,
      pieces,
      removedKeys,
    };
  })),
});

type PatchAssistantPartsArgs = {
  threadId: string;
  assistantMessageId: string;
  pieces: string[];
  parts: unknown[];
  metadata?: unknown;
  metrics?: AgentRunMetric[];
  agentPersistenceTokenHash: string;
};

type PatchAssistantResult =
  | { status: "saved"; pieces: string[]; removedKeys: string[] }
  | { status: "conflict" };

const deleteAssistantPartsBlobBestEffort = (key: string) =>
  R2Storage.use((storage) => storage.delete(key)).pipe(
    Effect.catch((error) => Effect.logWarning("Failed to delete assistant message parts blob", error)),
  );

const storeAssistantPiece = Effect.fnUntraced(function* (owner: { authorId: string; threadId: string; messageId: string }, bytes: Uint8Array) {
  const piece = yield* sha256Hex(bytes);
  const key = assistantPieceObjectKey({ ...owner, role: "assistant" }, piece);
  const fresh = yield* R2Storage.use((storage) => storage.store(key, bytes, {
    type: ASSISTANT_PARTS_CONTENT_TYPE,
    disposition: `attachment; filename="${safeObjectKeySegment(owner.messageId)}.json"`,
    cacheControl: "private, max-age=31536000, immutable",
  })).pipe(Effect.as(true), Effect.catchTag("R2ObjectExists", () => Effect.succeed(false)));
  return { piece, key, fresh };
});

const persistAssistantParts = Effect.fn("persistAssistantParts")(function* (
  args: PatchAssistantPartsArgs,
): Effect.fn.Return<AssistantSaveResult, R2Error | ConvexFailure, R2Storage | ActionContext> {
  const plan = planAssistantSave(args.parts as UIMessage["parts"], args.pieces.length > 0);
  const target: { authorId: string } | undefined = plan.piece || plan.open
    ? yield* runQuery(internal.messages.getAssistantAgentPatchTargetInternal, {
        threadId: args.threadId,
        assistantMessageId: args.assistantMessageId,
        tokenHash: args.agentPersistenceTokenHash,
      })
    : undefined;
  const store = (bytes: Uint8Array | undefined) => target && bytes
    ? storeAssistantPiece({ ...target, threadId: args.threadId, messageId: args.assistantMessageId }, bytes)
    : Effect.succeed(undefined);
  const stored = yield* Effect.all({
    piece: store(plan.piece),
    open: store(plan.open),
  }, { concurrency: "unbounded" });
  const discardFresh = Effect.forEach(
    [stored.piece, stored.open].flatMap((object) => object?.fresh ? [object.key] : []),
    deleteAssistantPartsBlobBestEffort,
    { discard: true },
  );
  const result: PatchAssistantResult = yield* runMutation(internal.messages.patchAssistantInternal, {
    authorId: target?.authorId,
    threadId: args.threadId,
    assistantMessageId: args.assistantMessageId,
    base: args.pieces,
    piece: stored.piece?.piece,
    pieceToolCallHashes: plan.pieceToolCallHashes,
    openPiece: stored.open?.piece,
    openToolCallHashes: plan.openToolCallHashes,
    parts: plan.inline,
    metadata: args.metadata,
    agentPersistenceTokenHash: args.agentPersistenceTokenHash,
    metrics: args.metrics,
  }).pipe(Effect.tapError(() => discardFresh));

  if (result.status === "conflict") {
    yield* discardFresh;
    return result;
  }
  yield* Effect.forEach(result.removedKeys, deleteAssistantPartsBlobBestEffort, { discard: true, concurrency: "unbounded" });
  return { status: "saved", pieces: result.pieces, flushed: plan.flushed };
});

export const patchAssistantFromAgent = action({
  args: {
    threadId: v.string(),
    assistantMessageId: v.string(),
    persistenceToken: v.string(),
    pieces: v.array(v.string()),
    parts: v.array(v.any()),
    metadata: v.optional(v.any()),
    metrics: v.optional(v.array(agentRunMetricValidator)),
  },
  handler: (ctx, args): Promise<AssistantSaveResult> => runDefaultAction(ctx, Effect.gen(function* () {
    const tokenHash = yield* hashAgentPersistenceToken(args.persistenceToken);
    return yield* persistAssistantParts({ ...args, agentPersistenceTokenHash: tokenHash });
  })),
});
