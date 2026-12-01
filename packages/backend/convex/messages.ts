import { pilotMessageOf } from "@autopr/shared/pilot";
import { isThreadSettled } from "@autopr/shared/thread-settled";
import type { AssistantBlobRequest } from "@autopr/shared/assistant-blob";
import { firstUserMessageForTitle } from "@autopr/shared/thread-title";
import { ConvexError, v } from "convex/values";
import type { UIMessage } from "ai";
import { Effect, Schema } from "effect";
import { HttpClient } from "effect/http";

import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { action, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import type { MutationCtx, QueryCtx } from "./_generated/server";
import { runMutation, runQuery, ActionContext } from "./lib/action";
import {
  hashAgentPersistenceToken,
  requireAgentPersistenceGrant,
  requireAgentSessionPersistenceGrant,
  sha256Hex,
} from "./lib/agentPersistence";
import { recordAgentRunMetrics } from "./lib/agentMetrics";
import { crewMemberActive, crewOf, MAX_CREW_THREADS, pilotPaused } from "./lib/pilot";
import { boundedRunIssue, endRun, machineThread, messageRoleValidator, runIssueValidator, type RunIssue } from "./lib/agentRun";
import { findOwnedProject, findOwnedThread, requireOwnedProject, requireOwnedThread, requireUserId } from "./lib/auth";
import { ClientError, type ConvexFailure } from "./lib/errors";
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

const agentUIMessageValidator = v.object({
  id: v.string(),
  role: messageRoleValidator,
  parts: v.array(v.any()),
  metadata: v.optional(v.any()),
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

async function requireMessageAccess(ctx: QueryCtx | MutationCtx, threadId: string, authorId: string) {
  const thread = await requireOwnedThread(ctx, threadId, authorId);
  await requireOwnedProject(ctx, thread.projectId, authorId);
  return thread;
}

async function findMessageAccess(ctx: QueryCtx, threadId: string, authorId: string) {
  const thread = await findOwnedThread(ctx, threadId, authorId);
  return thread && await findOwnedProject(ctx, thread.projectId, authorId) ? thread : null;
}

async function getOwnedR2Url(ctx: QueryCtx, authorId: string, key: string) {
  const upload = await ctx.db
    .query("uploadedImages")
    .withIndex("by_key", (q) => q.eq("key", key))
    .unique();

  if (!upload || upload.authorId !== authorId) {
    return null;
  }

  return await r2.getUrl(key, {
    expiresIn: SIGNED_URL_TTL_SECONDS,
  });
}

export const getOwnedR2UrlsInternal = internalQuery({
  args: {
    authorId: v.string(),
    keys: v.array(v.string()),
  },
  handler: async (ctx, args) => {
    const uniqueKeys = Array.from(new Set(args.keys));
    const entries = await Promise.all(
      uniqueKeys.map(async (key) => ({ key, url: await getOwnedR2Url(ctx, args.authorId, key) })),
    );
    return entries.flatMap(({ key, url }) => url === null ? [] : [{ key, url }]);
  },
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

async function refreshR2FilePartUrls(
  ctx: QueryCtx,
  authorId: string,
  parts: UIMessage["parts"],
): Promise<UIMessage["parts"]> {
  return await Promise.all(parts.map(async (part) => {
    const key = uploadedImageKey(part);

    if (!key || part.type !== "file") {
      return part;
    }

    const url = await getOwnedR2Url(ctx, authorId, key);

    return url ? { ...part, url } : part;
  }));
}

const loadOwnedR2Urls = Effect.fnUntraced(function* (authorId: string, partsList: ReadonlyArray<UIMessage["parts"]>) {
  const keys = collectR2FilePartKeys(partsList);
  if (keys.length === 0) return new Map<string, string>();
  const urls: Array<{ key: string; url: string }> = yield* runQuery(internal.messages.getOwnedR2UrlsInternal, { authorId, keys });
  return new Map(urls.map(({ key, url }) => [key, url]));
});

const refreshR2FilePartUrlsFromAction = Effect.fnUntraced(function* (authorId: string, parts: UIMessage["parts"]) {
  return applyR2FilePartUrls(parts, yield* loadOwnedR2Urls(authorId, [parts]));
});

export const listByThread = query({
  args: {
    threadId: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity || !await findMessageAccess(ctx, args.threadId, identity.subject)) {
      return [];
    }

    const messages = await ctx.db
      .query("messages")
      .withIndex("by_thread", (q) => q.eq("threadId", args.threadId))
      .order("asc")
      .collect();

    return await Promise.all(messages.map(async (message) => ({
      ...message,
      parts: await refreshR2FilePartUrls(ctx, identity.subject, message.parts),
    })));
  },
});

export const getFirstUserMessageForTitle = query({
  args: {
    threadId: v.string(),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;

    await requireMessageAccess(ctx, args.threadId, identity.subject);

    const messages = ctx.db
      .query("messages")
      .withIndex("by_thread_role_created", (q) => q.eq("threadId", args.threadId).eq("role", "user"))
      .order("asc");

    for await (const message of messages) {
      const text = firstUserMessageForTitle([message]);
      if (text) return text;
    }

    return null;
  },
});

export const listByThreadForHydrationInternal = internalQuery({
  args: {
    authorId: v.string(),
    threadId: v.string(),
    role: v.optional(messageRoleValidator),
  },
  handler: async (ctx, args) => {
    if (!await findMessageAccess(ctx, args.threadId, args.authorId)) {
      return [];
    }

    const { role } = args;
    if (role !== undefined) {
      return await ctx.db
        .query("messages")
        .withIndex("by_thread_role_created", (q) => q.eq("threadId", args.threadId).eq("role", role))
        .order("asc")
        .collect();
    }

    return await ctx.db
      .query("messages")
      .withIndex("by_thread", (q) => q.eq("threadId", args.threadId))
      .order("asc")
      .collect();
  },
});

export const listAssistantBlobMessagesForHydrationInternal = internalQuery({
  args: {
    authorId: v.string(),
    threadId: v.string(),
    blobs: v.array(assistantBlobRequestValidator),
  },
  handler: async (ctx, args) => {
    if (!await findMessageAccess(ctx, args.threadId, args.authorId)) {
      return null;
    }

    const requestedByMessageId = new Map(args.blobs.map((blob: AssistantBlobRequest) => [blob.messageId, blob]));
    const messages = await ctx.db
      .query("messages")
      .withIndex("by_thread", (q) => q.eq("threadId", args.threadId))
      .collect();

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
  },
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
  if (blob.expectedSha256 && (yield* Effect.promise(() => sha256Hex(bytes))) !== blob.expectedSha256) {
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

const currentIdentity = ActionContext.use(({ ctx }) => Effect.promise(() => ctx.auth.getUserIdentity()));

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

export const upsertIncomingAgentSessionMessagesInternal = internalMutation({
  args: {
    threadId: v.string(),
    tokenHash: v.string(),
    messages: v.array(agentUIMessageValidator),
  },
  handler: async (ctx, args) => {
    const { thread } = await requireAgentSessionPersistenceGrant(ctx, args);
    const now = Date.now();

    for (const message of args.messages) {
      if (message.role === "assistant") {
        continue;
      }

      const existing = await ctx.db
        .query("messages")
        .withIndex("by_message_id", (q) => q.eq("messageId", message.id))
        .filter((q) => q.eq(q.field("threadId"), args.threadId))
        .unique();

      if (existing) {
        if (existing.authorId !== thread.authorId || existing.projectId !== thread.projectId) {
          throw new ConvexError({ code: "UNAUTHORIZED" });
        }

        await ctx.db.patch(existing._id, {
          parts: message.parts,
          metadata: message.metadata,
          updatedAt: now,
        });
        continue;
      }

      await ctx.db.insert("messages", {
        threadId: args.threadId,
        projectId: thread.projectId,
        authorId: thread.authorId,
        messageId: message.id,
        role: message.role,
        parts: message.parts,
        metadata: message.metadata,
        createdAt: now,
        updatedAt: now,
      });
    }

    if (args.messages.length > 0) {
      const hasUserActivity = args.messages.some((message) => message.role === "user");
      await ctx.db.patch(thread._id, {
        updatedAt: now,
        ...(hasUserActivity ? { settledOverride: undefined, settledAt: undefined } : {}),
      });
    }

    return null;
  },
});

export const listByThreadForAgentSessionInternal = internalQuery({
  args: {
    threadId: v.string(),
    tokenHash: v.string(),
  },
  handler: async (ctx, args) => {
    const { thread } = await requireAgentSessionPersistenceGrant(ctx, args);
    const messages = await ctx.db
      .query("messages")
      .withIndex("by_thread", (q) => q.eq("threadId", args.threadId))
      .order("asc")
      .collect();

    return {
      authorId: thread.authorId,
      messages,
    };
  },
});

export const hydrateThreadFromAgentSession = action({
  args: {
    threadId: v.string(),
    persistenceToken: v.string(),
    incomingMessages: v.array(agentUIMessageValidator),
  },
  handler: (ctx, args): Promise<HydratedMessageDoc[]> => runDefaultAction(ctx, Effect.gen(function* () {
    const tokenHash = yield* Effect.promise(() => hashAgentPersistenceToken(args.persistenceToken));
    yield* runMutation(internal.messages.upsertIncomingAgentSessionMessagesInternal, {
      threadId: args.threadId,
      tokenHash,
      messages: args.incomingMessages,
    });

    const result: { authorId: string; messages: MessageDoc[] } = yield* runQuery(
      internal.messages.listByThreadForAgentSessionInternal,
      { threadId: args.threadId, tokenHash },
    );
    return yield* hydrateMessageDocs(result.authorId, result.messages);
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
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const thread = await requireMessageAccess(ctx, args.threadId, authorId);

    if (thread.projectId !== args.projectId) {
      throw new ConvexError({ code: "UNAUTHORIZED" });
    }

    const existingUser = (await ctx.db
      .query("messages")
      .withIndex("by_thread_message_id", (q) =>
        q.eq("threadId", args.threadId).eq("messageId", args.userMessage.messageId),
      )
      .collect())
      .find((message) => message.role === "user");

    const replayed = existingUser
      ? await ctx.db
          .query("messages")
          .withIndex("by_thread_role_created", (q) =>
            q.eq("threadId", args.threadId).eq("role", "assistant").gte("createdAt", existingUser.createdAt),
          )
          .order("asc")
          .first()
      : null;
    const existingAssistant = replayed
      ?? (await ctx.db
        .query("messages")
        .withIndex("by_thread_message_id", (q) =>
          q.eq("threadId", args.threadId).eq("messageId", args.assistantMessageId),
        )
        .collect())
        .find((message) => message.role === "assistant");

    if (existingAssistant) {
      return existingAssistant.messageId;
    }

    const now = Date.now();
    if (thread.currentRunId || (thread.runReservation && thread.runReservation.expiresAt > now)) {
      throw new ConvexError({ code: "AGENT_RUN_ACTIVE" });
    }
    const machine = await machineThread(ctx, thread);
    if (isGitLeaseActive(thread, now) || isGitLeaseActive(machine, now)) {
      throw new ConvexError({ code: "GIT_OPERATION_ACTIVE" });
    }
    requireThreadMachineAvailable(machine);
    const { automatic } = args;
    if (automatic && (!thread.autopilot?.enabled || !thread.autopilot.handledWakeKeys.includes(automatic.wakeKey))) {
      throw new ConvexError({ code: "AUTOPILOT_WAKE_STALE" });
    }
    const pilotMetadata = pilotMessageOf(args.userMessage.metadata);
    const pilotMessage = pilotMetadata?.kind;
    const crewReport = pilotMessage === "crew_report";
    if (crewReport && (!thread.pilot || thread.pilot.archivedAt || pilotPaused(thread.pilot))) {
      throw new ConvexError({ code: "PILOT_WAKE_STALE" });
    }
    const fromUser = !automatic && !pilotMessage;
    if (pilotMessage === "from_pilot" && thread.pilotThreadId && isThreadSettled(thread, now)) {
      const crew = await crewOf(ctx, { threadId: thread.pilotThreadId, authorId });
      if (crew.filter((member) => crewMemberActive(member, now)).length >= MAX_CREW_THREADS) {
        throw new ConvexError({
          code: "CREW_FULL",
          message: `The crew already has ${MAX_CREW_THREADS} active threads. Release or archive one before reactivating this thread.`,
        });
      }
    }
    await ctx.db.insert("messages", {
      threadId: args.threadId,
      projectId: args.projectId,
      authorId,
      messageId: args.userMessage.messageId,
      role: "user",
      parts: args.userMessage.parts,
      metadata: args.userMessage.metadata,
      createdAt: now,
      updatedAt: now,
    });

    await ctx.db.insert("messages", {
      threadId: args.threadId,
      projectId: args.projectId,
      authorId,
      messageId: args.assistantMessageId,
      role: "assistant",
      parts: [],
      agentPersistenceTokenHash: args.agentPersistenceTokenHash,
      createdAt: now,
      updatedAt: now,
    });

    await ctx.db.patch(thread._id, {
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
      runReservation: { assistantMessageId: args.assistantMessageId, expiresAt: now + RUN_RESERVATION_MS },
      updatedAt: now,
      settledOverride: undefined,
      settledAt: undefined,
    });

    if (crewReport) {
      const reports = pilotMetadata?.reports ?? [];
      const members = await Promise.all(reports.map((report) => findOwnedThread(ctx, report.threadId, authorId)));
      for (const [index, report] of reports.entries()) {
        const member = members[index];
        if (member?.pilotThreadId === thread.threadId && member.crewReportAt === report.reportedAt) {
          await ctx.db.patch(member._id, { crewReportAt: undefined });
        }
      }
    }

    return args.assistantMessageId;
  },
});

export const getAssistantPatchTargetInternal = internalQuery({
  args: {
    authorId: v.string(),
    threadId: v.string(),
    assistantMessageId: v.string(),
  },
  handler: async (ctx, args) => {
    await requireMessageAccess(ctx, args.threadId, args.authorId);
    const assistant = await ctx.db
      .query("messages")
      .withIndex("by_message_id", (q) => q.eq("messageId", args.assistantMessageId))
      .first();

    if (
      !assistant ||
      assistant.authorId !== args.authorId ||
      assistant.threadId !== args.threadId ||
      assistant.role !== "assistant"
    ) {
      throw new ConvexError({ code: "NOT_FOUND" });
    }

    return {
      projectId: assistant.projectId,
    };
  },
});

export const getAssistantAgentPatchTargetInternal = internalQuery({
  args: {
    threadId: v.string(),
    assistantMessageId: v.string(),
    tokenHash: v.string(),
  },
  handler: async (ctx, args) => {
    const { assistant } = await requireAgentPersistenceGrant(ctx, args);

    return {
      authorId: assistant.authorId,
    };
  },
});

export const getAgentSessionPersistenceTargetInternal = internalQuery({
  args: {
    threadId: v.string(),
    tokenHash: v.string(),
  },
  handler: async (ctx, args) => {
    const { thread } = await requireAgentSessionPersistenceGrant(ctx, args);
    return {
      authorId: thread.authorId,
      projectId: thread.projectId,
    };
  },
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
  handler: async (ctx, args) => {
    const thread = args.agentPersistenceTokenHash
      ? (await requireAgentPersistenceGrant(ctx, {
          threadId: args.threadId,
          assistantMessageId: args.assistantMessageId,
          tokenHash: args.agentPersistenceTokenHash,
        })).thread
      : await requireMessageAccess(ctx, args.threadId, args.authorId);
    const assistant = await ctx.db
      .query("messages")
      .withIndex("by_message_id", (q) => q.eq("messageId", args.assistantMessageId))
      .first();

    if (
      !assistant ||
      assistant.authorId !== args.authorId ||
      assistant.threadId !== args.threadId ||
      assistant.role !== "assistant"
    ) {
      throw new ConvexError({ code: "NOT_FOUND" });
    }

    const previousPartsR2Key = assistant.partsR2Key;
    const now = Date.now();
    await ctx.db.patch(assistant._id, {
      parts: args.parts,
      partsR2Key: args.partsR2Key,
      partsBlobContentType: args.partsBlobContentType,
      partsBlobSizeBytes: args.partsBlobSizeBytes,
      partsBlobSha256: args.partsBlobSha256,
      metadata: args.metadata,
      updatedAt: now,
    });

    await ctx.db.patch(thread._id, {
      updatedAt: now,
    });
    if (args.agentPersistenceTokenHash && args.metrics) {
      await recordAgentRunMetrics(ctx, thread, args.assistantMessageId, args.metrics);
    }

    return { previousPartsR2Key };
  },
});

async function endSessionTurn(
  ctx: MutationCtx,
  thread: Doc<"threads">,
  args: { tokenHash: string; lastEventId?: string; issue?: RunIssue },
) {
  const remainingGrants = thread.agentSessionPersistenceTokenHashes
    ?.filter((tokenHash) => tokenHash !== args.tokenHash) ?? [];
  await endRun(ctx, thread, {
    triggerSessionCreatedAt: thread.triggerSessionCreatedAt ?? Date.now(),
    triggerSessionLastEventId: args.lastEventId ?? thread.triggerSessionLastEventId,
    agentSessionPersistenceTokenHashes: remainingGrants.length > 0 ? remainingGrants : undefined,
    agentRunIssue: args.issue && boundedRunIssue(args.issue),
    workflowIssue: undefined,
  });
}

export const completeAgentSessionTurnInternal = internalMutation({
  args: {
    threadId: v.string(),
    tokenHash: v.string(),
    runId: v.string(),
    lastEventId: v.optional(v.string()),
    assistantMessageId: v.string(),
    parts: v.array(v.any()),
    partsR2Key: v.optional(v.string()),
    partsBlobContentType: v.optional(v.string()),
    partsBlobSizeBytes: v.optional(v.number()),
    partsBlobSha256: v.optional(v.string()),
    metadata: v.optional(v.any()),
    issue: v.optional(runIssueValidator),
  },
  handler: async (ctx, args) => {
    const { thread } = await requireAgentSessionPersistenceGrant(ctx, args);
    const assistant = await ctx.db
      .query("messages")
      .withIndex("by_message_id", (q) => q.eq("messageId", args.assistantMessageId))
      .filter((q) => q.eq(q.field("threadId"), args.threadId))
      .unique();

    if (
      assistant &&
      (assistant.authorId !== thread.authorId ||
        assistant.projectId !== thread.projectId ||
        assistant.role !== "assistant")
    ) {
      throw new ConvexError({ code: "UNAUTHORIZED" });
    }

    const now = Date.now();
    const previousPartsR2Key = assistant?.partsR2Key;
    const assistantPatch = {
      parts: args.parts,
      partsR2Key: args.partsR2Key,
      partsBlobContentType: args.partsBlobContentType,
      partsBlobSizeBytes: args.partsBlobSizeBytes,
      partsBlobSha256: args.partsBlobSha256,
      metadata: args.metadata,
      updatedAt: now,
    };

    if (assistant) {
      await ctx.db.patch(assistant._id, assistantPatch);
    } else {
      await ctx.db.insert("messages", {
        threadId: args.threadId,
        projectId: thread.projectId,
        authorId: thread.authorId,
        messageId: args.assistantMessageId,
        role: "assistant",
        ...assistantPatch,
        createdAt: now,
      });
    }

    await endSessionTurn(ctx, thread, args);
    return { previousPartsR2Key };
  },
});

export const settleAgentSessionTurnInternal = internalMutation({
  args: {
    threadId: v.string(),
    tokenHash: v.string(),
    runId: v.string(),
    lastEventId: v.optional(v.string()),
    issue: v.optional(runIssueValidator),
  },
  handler: async (ctx, args) => {
    const { thread } = await requireAgentSessionPersistenceGrant(ctx, args);
    await endSessionTurn(ctx, thread, args);
    return null;
  },
});

type PatchAssistantPartsArgs = {
  threadId: string;
  assistantMessageId: string;
  parts: unknown[];
  metadata?: unknown;
  metrics?: AgentRunMetric[];
  agentPersistenceTokenHash?: string;
  agentSessionCompletion?: {
    tokenHash: string;
    runId: string;
    lastEventId?: string;
    issue?: RunIssue;
  };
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
  const sha256 = yield* Effect.promise(() => sha256Hex(encoded.bytes));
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
  const result: { previousPartsR2Key?: string } = yield* (args.agentSessionCompletion
    ? runMutation(internal.messages.completeAgentSessionTurnInternal, {
        ...storedParts,
        tokenHash: args.agentSessionCompletion.tokenHash,
        runId: args.agentSessionCompletion.runId,
        lastEventId: args.agentSessionCompletion.lastEventId,
        issue: args.agentSessionCompletion.issue,
      })
    : runMutation(internal.messages.patchAssistantInternal, {
        ...storedParts,
        authorId,
        agentPersistenceTokenHash: args.agentPersistenceTokenHash,
        metrics: args.metrics,
      })).pipe(
    Effect.tapError(() => storedNewBlobKey ? deleteAssistantPartsBlobBestEffort(storedNewBlobKey) : Effect.void),
  );

  if (result.previousPartsR2Key && result.previousPartsR2Key !== partsR2Key) {
    yield* deleteAssistantPartsBlobBestEffort(result.previousPartsR2Key);
  }
  return null;
});

export const patchAssistant = action({
  args: {
    threadId: v.string(),
    assistantMessageId: v.string(),
    parts: v.array(v.any()),
    metadata: v.optional(v.any()),
  },
  handler: (ctx, args): Promise<null> => runDefaultAction(ctx, Effect.gen(function* () {
    const identity = yield* currentIdentity;
    if (!identity) return yield* new ClientError({ code: "UNAUTHORIZED" });

    yield* runQuery(internal.messages.getAssistantPatchTargetInternal, {
      authorId: identity.subject,
      threadId: args.threadId,
      assistantMessageId: args.assistantMessageId,
    });
    return yield* persistAssistantParts(identity.subject, args);
  })),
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
    const tokenHash = yield* Effect.promise(() => hashAgentPersistenceToken(args.persistenceToken));
    const target: { authorId: string } = yield* runQuery(internal.messages.getAssistantAgentPatchTargetInternal, {
      threadId: args.threadId,
      assistantMessageId: args.assistantMessageId,
      tokenHash,
    });
    return yield* persistAssistantParts(target.authorId, { ...args, agentPersistenceTokenHash: tokenHash });
  })),
});

export const completeAgentSessionTurnFromAgent = action({
  args: {
    threadId: v.string(),
    persistenceToken: v.string(),
    runId: v.string(),
    lastEventId: v.optional(v.string()),
    responseMessage: v.optional(agentUIMessageValidator),
    issue: v.optional(runIssueValidator),
  },
  handler: (ctx, args): Promise<null> => runDefaultAction(ctx, Effect.gen(function* () {
    const tokenHash = yield* Effect.promise(() => hashAgentPersistenceToken(args.persistenceToken));
    const target: { authorId: string; projectId: string } = yield* runQuery(
      internal.messages.getAgentSessionPersistenceTargetInternal,
      { threadId: args.threadId, tokenHash },
    );

    if (!args.responseMessage || args.responseMessage.role !== "assistant") {
      return yield* runMutation(internal.messages.settleAgentSessionTurnInternal, {
        threadId: args.threadId,
        tokenHash,
        runId: args.runId,
        lastEventId: args.lastEventId,
        issue: args.issue,
      });
    }

    return yield* persistAssistantParts(target.authorId, {
      threadId: args.threadId,
      assistantMessageId: args.responseMessage.id,
      parts: args.responseMessage.parts,
      metadata: args.responseMessage.metadata,
      agentSessionCompletion: { tokenHash, runId: args.runId, lastEventId: args.lastEventId, issue: args.issue },
    });
  })),
});
