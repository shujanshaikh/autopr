import { pilotMessageOf } from "@autopr/shared/pilot";
import { activeRun, isThreadBusy } from "@autopr/shared/thread-run";
import { isThreadSettled } from "@autopr/shared/thread-settled";
import type { AssistantBlobRequest } from "@autopr/shared/assistant-blob";
import { firstUserMessageForTitle } from "@autopr/shared/thread-title";
import { v } from "convex/values";
import { isToolUIPart, type UIMessage } from "ai";
import { Clock, Effect, Schema } from "effect";
import { HttpClient } from "effect/http";

import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import { runMutation, runQuery, type ActionContext } from "./lib/action";
import {
  hashAgentPersistenceToken,
  requireAgentPersistenceGrant,
  sha256Hex,
} from "./lib/agentPersistence";
import { recordAgentRunMetrics } from "./lib/agentMetrics";
import { crewMemberActive, crewOf, MAX_CREW_THREADS, pilotPaused } from "./lib/pilot";
import { machineThread, messageRoleValidator } from "./lib/agentRun";
import { findOwnedProject, findOwnedThread, requireOwnedProject, requireOwnedThread } from "./lib/auth";
import { ClientError, type ConvexFailure } from "./lib/errors";
import {
  convexPromise,
  currentIdentity,
  currentUserId,
  dbRead,
  dbWrite,
  type QueryContext,
  runMutationHandler,
  runQueryHandler,
} from "./lib/functions";
import { isGitLeaseActive } from "./lib/gitWorkflow";
import { requireThreadMachineAvailable } from "./lib/threadMachine";
import { agentRunMetricValidator, type AgentRunMetric } from "./lib/modelScorecard";
import { r2, type R2Error, R2Storage, safeObjectKeySegment, SIGNED_URL_TTL_SECONDS, uploadedImageKey } from "./lib/r2";
import { runDefaultAction } from "./lib/runtime";

const ASSISTANT_PARTS_CONTENT_TYPE = "application/json; charset=utf-8";
const ASSISTANT_PARTS_URL_EXPIRES_IN_SECONDS = 60;
const ASSISTANT_PARTS_INLINE_MAX_BYTES = 32 * 1024;

type MessageDoc = Doc<"messages">;
type HydratedMessageDoc = MessageDoc & {
  parts: UIMessage["parts"];
};

const assistantBlobRequestValidator = v.object({
  messageId: v.string(),
  partsR2Key: v.string(),
  partsBlobSizeBytes: v.optional(v.number()),
  partsBlobSha256: v.optional(v.string()),
});

function assistantPartsObjectKey(authorId: string, threadId: string, messageId: string, sha256: string) {
  return [
    "assistant-message-parts",
    safeObjectKeySegment(authorId),
    safeObjectKeySegment(threadId),
    safeObjectKeySegment(messageId),
    `${sha256}.json`,
  ].join("/");
}

function encodeAssistantParts(parts: UIMessage["parts"]) {
  const bytes = new TextEncoder().encode(JSON.stringify(parts));
  return {
    bytes,
    sizeBytes: bytes.byteLength,
  };
}

const decodeAssistantParts = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.Unknown)));

class AssistantPartsBlobError extends Schema.TaggedError<AssistantPartsBlobError>()("AssistantPartsBlobError", {
  key: Schema.String,
  problem: Schema.Literals(["not_found", "size_mismatch", "hash_mismatch"]),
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
  return message.parts.length > 0
    ? message.parts as UIMessage["parts"]
    : assistantPartsUnavailable();
}

function shouldStoreAssistantPartsInline(sizeBytes: number) {
  return sizeBytes <= ASSISTANT_PARTS_INLINE_MAX_BYTES;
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

  return yield* convexPromise(() => r2.getUrl(key, { expiresIn: SIGNED_URL_TTL_SECONDS }));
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
      parts,
      partsR2Key: message.partsR2Key,
      partsBlobContentType: message.partsBlobContentType,
      partsBlobSizeBytes: message.partsBlobSizeBytes,
      partsBlobSha256: message.partsBlobSha256,
      metadata: message.metadata,
      createdAt: message.createdAt,
      updatedAt: message.updatedAt,
    })), {
    concurrency: "unbounded",
  });

export const listEarlierTurns = query({
  args: {
    threadId: v.string(),
  },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const identity = yield* currentIdentity;
    const latestUser = identity ? yield* latestUserMessage(args.threadId) : null;
    if (!identity || !latestUser || latestUser.authorId !== identity.subject) {
      return [];
    }

    const messages = yield* dbRead((db) => db
      .query("messages")
      .withIndex("by_thread_created", (q) => q.eq("threadId", args.threadId).lt("createdAt", latestUser.createdAt))
      .collect());

    return yield* withFreshFileUrls(identity.subject, messages);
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

export const listByThreadForHydrationInternal = internalQuery({
  args: {
    authorId: v.string(),
    threadId: v.string(),
    role: v.optional(messageRoleValidator),
  },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    if (!(yield* findMessageAccess(args.threadId, args.authorId))) {
      return [];
    }

    const { role } = args;
    if (role !== undefined) {
      return yield* dbRead((db) => db
        .query("messages")
        .withIndex("by_thread_role_created", (q) => q.eq("threadId", args.threadId).eq("role", role))
        .order("asc")
        .collect());
    }

    return yield* dbRead((db) => db
      .query("messages")
      .withIndex("by_thread", (q) => q.eq("threadId", args.threadId))
      .order("asc")
      .collect());
  })),
});

export const listAssistantBlobMessagesForHydrationInternal = internalQuery({
  args: {
    authorId: v.string(),
    threadId: v.string(),
    blobs: v.array(assistantBlobRequestValidator),
  },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    if (!(yield* findMessageAccess(args.threadId, args.authorId))) {
      return null;
    }

    const requestedByMessageId = new Map(args.blobs.map((blob: AssistantBlobRequest) => [blob.messageId, blob]));
    const messages = yield* dbRead((db) => db
      .query("messages")
      .withIndex("by_thread", (q) => q.eq("threadId", args.threadId))
      .collect());

    return messages.filter((message) => {
      const requested = requestedByMessageId.get(message.messageId);

      return (
        requested !== undefined &&
        message.role === "assistant" &&
        message.authorId === args.authorId &&
        message.partsR2Key === requested.partsR2Key &&
        message.partsBlobSizeBytes === requested.partsBlobSizeBytes &&
        message.partsBlobSha256 === requested.partsBlobSha256
      );
    });
  })),
});

const readAssistantPartsBlob = Effect.fnUntraced(function* (blob: {
  key: string;
  expectedSizeBytes?: number;
  expectedSha256?: string;
}) {
  const url = yield* R2Storage.use((storage) => storage.url(blob.key, ASSISTANT_PARTS_URL_EXPIRES_IN_SECONDS));
  const response = yield* HttpClient.get(url);
  if (response.status < 200 || response.status >= 300) {
    return yield* new AssistantPartsBlobError({ key: blob.key, problem: "not_found", status: response.status });
  }

  const bytes = new Uint8Array(yield* response.arrayBuffer);
  if (blob.expectedSizeBytes !== undefined && bytes.byteLength !== blob.expectedSizeBytes) {
    return yield* new AssistantPartsBlobError({ key: blob.key, problem: "size_mismatch" });
  }
  if (blob.expectedSha256 && (yield* sha256Hex(bytes)) !== blob.expectedSha256) {
    return yield* new AssistantPartsBlobError({ key: blob.key, problem: "hash_mismatch" });
  }

  return (yield* decodeAssistantParts(new TextDecoder().decode(bytes))) as UIMessage["parts"];
});

const readAssistantPartsWithStatus = (message: MessageDoc) => {
  if (message.role !== "assistant" || !message.partsR2Key) {
    return Effect.succeed({ parts: message.parts as UIMessage["parts"], unavailable: false });
  }
  return readAssistantPartsBlob({
    key: message.partsR2Key,
    expectedSizeBytes: message.partsBlobSizeBytes,
    expectedSha256: message.partsBlobSha256,
  }).pipe(
    Effect.map((parts) => ({ parts, unavailable: false })),
    Effect.catch((error) =>
      Effect.logWarning("Failed to hydrate assistant message parts").pipe(
        Effect.annotateLogs({ messageId: message.messageId, error: error.message }),
        Effect.as({ parts: fallbackAssistantParts(message), unavailable: true }),
      )),
  );
};

const readAssistantPartsForMessage = (message: MessageDoc) =>
  Effect.map(readAssistantPartsWithStatus(message), ({ parts }) => parts);

const hydrateMessageDocs = Effect.fnUntraced(function* (authorId: string, messages: MessageDoc[]) {
  const hydratedParts = yield* Effect.forEach(
    messages,
    (message) => readAssistantPartsForMessage(message),
    { concurrency: "unbounded" },
  );
  const urls = yield* loadOwnedR2Urls(authorId, hydratedParts);
  return messages.map((message, index): HydratedMessageDoc => ({
    ...message,
    parts: applyR2FilePartUrls(hydratedParts[index]!, urls),
  }));
});

export const listByThreadHydrated = action({
  args: {
    threadId: v.string(),
    role: v.optional(messageRoleValidator),
  },
  handler: (ctx, args): Promise<HydratedMessageDoc[]> => runDefaultAction(ctx, Effect.gen(function* () {
    const identity = yield* currentIdentity;
    if (!identity) return [];

    const messages: MessageDoc[] = yield* runQuery(internal.messages.listByThreadForHydrationInternal, {
      authorId: identity.subject,
      threadId: args.threadId,
      role: args.role,
    });
    return yield* hydrateMessageDocs(identity.subject, messages);
  })),
});

const MAX_AGENT_HISTORY_MESSAGES = 50;
const MAX_AGENT_HISTORY_SKIP = 200;
const AGENT_HISTORY_HYDRATION = 6;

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
      messages: latest.slice(skip, skip + limit).reverse(),
      older: latest.length > skip + limit,
    };
  })),
});

function spokenParts(parts: UIMessage["parts"]): UIMessage["parts"] {
  return parts.flatMap((part): UIMessage["parts"] => {
    if (part.type === "text" || part.type === "file") return [part];
    return isToolUIPart(part) ? [{ type: part.type, toolCallId: part.toolCallId, state: part.state } as UIMessage["parts"][number]] : [];
  });
}

type AgentHistory = { threadId: string; title: string; older: boolean; messages: HydratedMessageDoc[] };

export const listThreadFromAgent = action({
  args: { ...agentHistoryArgs, persistenceToken: v.string() },
  handler: (ctx, { persistenceToken, ...args }): Promise<AgentHistory | null> =>
    runDefaultAction(ctx, Effect.gen(function* () {
      const tokenHash = yield* hashAgentPersistenceToken(persistenceToken);
      const found: (Omit<AgentHistory, "messages"> & { authorId: string; messages: MessageDoc[] }) | null = yield* runQuery(
        internal.messages.listThreadForAgentInternal,
        { ...args, tokenHash },
      );
      if (!found) return null;
      const parts = yield* Effect.forEach(found.messages, (message) =>
        Effect.map(readAssistantPartsForMessage(message), (hydrated) =>
          message.messageId === args.assistantMessageId ? hydrated : spokenParts(hydrated)),
      { concurrency: AGENT_HISTORY_HYDRATION });
      const urls = yield* loadOwnedR2Urls(found.authorId, parts);
      return {
        threadId: found.threadId,
        title: found.title,
        older: found.older,
        messages: found.messages.map((message, index): HydratedMessageDoc => ({ ...message, parts: applyR2FilePartUrls(parts[index]!, urls) })),
      };
    })),
});

export const hydrateAssistantParts = action({
  args: {
    threadId: v.string(),
    blobs: v.array(assistantBlobRequestValidator),
  },
  handler: (ctx, args): Promise<Array<AssistantBlobRequest & { parts: UIMessage["parts"]; unavailable?: boolean }>> =>
    runDefaultAction(ctx, Effect.gen(function* () {
      const identity = yield* currentIdentity;
      if (!identity || args.blobs.length === 0) return [];

      const messages: MessageDoc[] | null = yield* runQuery(
        internal.messages.listAssistantBlobMessagesForHydrationInternal,
        { authorId: identity.subject, threadId: args.threadId, blobs: args.blobs },
      );
      if (!messages) return [];

      const messagesById = new Map(messages.map((message) => [message.messageId, message]));
      return yield* Effect.forEach(args.blobs, Effect.fnUntraced(function* (blob) {
        const message = messagesById.get(blob.messageId);
        if (!message) return { ...blob, parts: assistantPartsUnavailable(), unavailable: true };

        const { parts, unavailable } = yield* readAssistantPartsWithStatus(message);
        return {
          messageId: message.messageId,
          partsR2Key: message.partsR2Key ?? blob.partsR2Key,
          partsBlobSizeBytes: message.partsBlobSizeBytes,
          partsBlobSha256: message.partsBlobSha256,
          parts: yield* refreshR2FilePartUrlsFromAction(identity.subject, parts),
          unavailable,
        };
      }), { concurrency: "unbounded" });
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
    automatic: v.optional(v.object({ wakeKey: v.string(), feedbackCursor: v.optional(v.string()) })),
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

    if (existingAssistant) {
      return existingAssistant.messageId;
    }

    const now = yield* Clock.currentTimeMillis;
    if (isThreadBusy(thread, now)) {
      return yield* new ClientError({ code: "AGENT_RUN_ACTIVE" });
    }
    const machine = yield* machineThread(thread);
    if (isGitLeaseActive(thread, now) || isGitLeaseActive(machine, now)) {
      return yield* new ClientError({ code: "GIT_OPERATION_ACTIVE" });
    }
    yield* requireThreadMachineAvailable(machine);
    const { automatic } = args;
    if (automatic && (!thread.autopilot?.enabled || !thread.autopilot.handledWakeKeys.includes(automatic.wakeKey))) {
      return yield* new ClientError({ code: "AUTOPILOT_WAKE_STALE" });
    }
    const pilotMetadata = pilotMessageOf(args.userMessage.metadata);
    const pilotMessage = pilotMetadata?.kind;
    const crewReport = pilotMessage === "crew_report";
    if (crewReport && (!thread.pilot || thread.pilot.archivedAt || pilotPaused(thread.pilot))) {
      return yield* new ClientError({ code: "PILOT_WAKE_STALE" });
    }
    const fromUser = !automatic && !pilotMessage;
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
      run: { status: "queued", assistantMessageId: args.assistantMessageId, expiresAt: now + RUN_RESERVATION_MS },
      updatedAt: now,
      settledOverride: undefined,
      settledAt: undefined,
    }));

    if (crewReport) {
      const reports = pilotMetadata?.reports ?? [];
      const members = yield* Effect.forEach(reports, (report) => findOwnedThread(report.threadId, authorId), {
        concurrency: "unbounded",
      });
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
    authorId: v.string(),
    threadId: v.string(),
    assistantMessageId: v.string(),
    parts: v.array(v.any()),
    partsR2Key: v.optional(v.string()),
    partsBlobContentType: v.optional(v.string()),
    partsBlobSizeBytes: v.optional(v.number()),
    partsBlobSha256: v.optional(v.string()),
    agentPersistenceTokenHash: v.optional(v.string()),
    metadata: v.optional(v.any()),
    metrics: v.optional(v.array(agentRunMetricValidator)),
  },
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = args.agentPersistenceTokenHash
      ? (yield* requireAgentPersistenceGrant({
          threadId: args.threadId,
          assistantMessageId: args.assistantMessageId,
          tokenHash: args.agentPersistenceTokenHash,
        })).thread
      : yield* requireMessageAccess(args.threadId, args.authorId);
    const assistant = yield* dbRead((db) => db
      .query("messages")
      .withIndex("by_message_id", (q) => q.eq("messageId", args.assistantMessageId))
      .first());

    if (
      !assistant ||
      assistant.authorId !== args.authorId ||
      assistant.threadId !== args.threadId ||
      assistant.role !== "assistant"
    ) {
      return yield* new ClientError({ code: "NOT_FOUND" });
    }

    const previousPartsR2Key = assistant.partsR2Key;
    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(assistant._id, {
      parts: args.parts,
      partsR2Key: args.partsR2Key,
      partsBlobContentType: args.partsBlobContentType,
      partsBlobSizeBytes: args.partsBlobSizeBytes,
      partsBlobSha256: args.partsBlobSha256,
      metadata: args.metadata,
      updatedAt: now,
    }));

    if (!activeRun(thread)) {
      yield* dbWrite((db) => db.patch(thread._id, { updatedAt: now }));
    }
    if (args.agentPersistenceTokenHash && args.metrics) {
      yield* recordAgentRunMetrics(thread, args.assistantMessageId, args.metrics);
    }

    return { previousPartsR2Key };
  })),
});

type PatchAssistantPartsArgs = {
  threadId: string;
  assistantMessageId: string;
  parts: unknown[];
  metadata?: unknown;
  metrics?: AgentRunMetric[];
  agentPersistenceTokenHash?: string;
};

const deleteAssistantPartsBlobBestEffort = (key: string) =>
  R2Storage.use((storage) => storage.delete(key)).pipe(
    Effect.catch((error) => Effect.logWarning("Failed to delete assistant message parts blob", error)),
  );

const persistAssistantParts = Effect.fn("persistAssistantParts")(function* (
  authorId: string,
  args: PatchAssistantPartsArgs,
): Effect.fn.Return<null, R2Error | ConvexFailure, R2Storage | ActionContext> {
  const parts = args.parts as UIMessage["parts"];
  const encoded = encodeAssistantParts(parts);
  const sha256 = yield* sha256Hex(encoded.bytes);
  const shouldStoreInline = shouldStoreAssistantPartsInline(encoded.sizeBytes);
  const partsR2Key = shouldStoreInline
    ? undefined
    : assistantPartsObjectKey(authorId, args.threadId, args.assistantMessageId, sha256);

  const storedNewBlobKey = partsR2Key
    ? yield* R2Storage.use((storage) => storage.store(partsR2Key, encoded.bytes, {
        type: ASSISTANT_PARTS_CONTENT_TYPE,
        disposition: `attachment; filename="${safeObjectKeySegment(args.assistantMessageId)}.json"`,
        cacheControl: "private, max-age=31536000, immutable",
      })).pipe(Effect.as(partsR2Key), Effect.catchTag("R2ObjectExists", () => Effect.void))
    : undefined;

  const storedParts = {
    threadId: args.threadId,
    assistantMessageId: args.assistantMessageId,
    parts: shouldStoreInline ? parts : [],
    partsR2Key,
    partsBlobContentType: partsR2Key ? ASSISTANT_PARTS_CONTENT_TYPE : undefined,
    partsBlobSizeBytes: partsR2Key ? encoded.sizeBytes : undefined,
    partsBlobSha256: partsR2Key ? sha256 : undefined,
    metadata: args.metadata,
  };
  const result: { previousPartsR2Key?: string } = yield* runMutation(internal.messages.patchAssistantInternal, {
    ...storedParts,
    authorId,
    agentPersistenceTokenHash: args.agentPersistenceTokenHash,
    metrics: args.metrics,
  }).pipe(
    Effect.tapError(() => storedNewBlobKey ? deleteAssistantPartsBlobBestEffort(storedNewBlobKey) : Effect.void),
  );

  if (result.previousPartsR2Key && result.previousPartsR2Key !== partsR2Key) {
    yield* deleteAssistantPartsBlobBestEffort(result.previousPartsR2Key);
  }
  return null;
});

export const patchAssistantFromAgent = action({
  args: {
    threadId: v.string(),
    assistantMessageId: v.string(),
    persistenceToken: v.string(),
    parts: v.array(v.any()),
    metadata: v.optional(v.any()),
    metrics: v.optional(v.array(agentRunMetricValidator)),
  },
  handler: (ctx, args): Promise<null> => runDefaultAction(ctx, Effect.gen(function* () {
    const tokenHash = yield* hashAgentPersistenceToken(args.persistenceToken);
    const target: { authorId: string } = yield* runQuery(internal.messages.getAssistantAgentPatchTargetInternal, {
      threadId: args.threadId,
      assistantMessageId: args.assistantMessageId,
      tokenHash,
    });
    return yield* persistAssistantParts(target.authorId, { ...args, agentPersistenceTokenHash: tokenHash });
  })),
});
