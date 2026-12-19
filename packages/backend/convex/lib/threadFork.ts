import { isThreadBusy } from "@autopr/shared/thread-run";
import { Clock, Effect } from "effect";

import type { Doc } from "../_generated/dataModel";
import { assistantPieceObjectKeys, partsOwnerOf } from "./assistantPieces";
import { findOwnedThread, requireOwnedThread } from "./auth";
import { ClientError } from "./errors";
import { dbRead, dbWrite } from "./functions";
import { hasOwnMachine } from "./subagent";
import { threadMachineTarget } from "./threadMachine";
import { awaitsForkedMachine, createThreadFeatureBranch, readyThreadWorktree } from "./threadWorktree";

export const partsSharedWithForks = (owner: { threadId: string; messageId: string }) =>
  dbRead((db) => db
    .query("messages")
    .withIndex("by_parts_owner", (q) => q.eq("partsOwner.threadId", owner.threadId).eq("partsOwner.messageId", owner.messageId))
    .first()).pipe(Effect.map((message) => message !== null));

export const forkSourceMachine = Effect.fnUntraced(function* (thread: Doc<"threads">) {
  let fork = awaitsForkedMachine(thread);
  while (fork) {
    const source: Doc<"threads"> | null = yield* findOwnedThread(fork.threadId, thread.authorId);
    if (!source) return null;
    if (readyThreadWorktree(source)) return threadMachineTarget(source) ?? null;
    fork = awaitsForkedMachine(source);
  }
  return null;
});

export const forkThread = Effect.fnUntraced(function* (args: { threadId: string; messageId: string }) {
  const source = yield* requireOwnedThread(args.threadId);
  const { authorId, projectId } = source;
  if (source.pilot || !hasOwnMachine(source)) {
    return yield* new ClientError({ code: "THREAD_NOT_FORKABLE", message: "This thread cannot be forked." });
  }
  const reply = yield* dbRead((db) => db
    .query("messages")
    .withIndex("by_thread_message_id", (q) => q.eq("threadId", source.threadId).eq("messageId", args.messageId))
    .first());
  if (reply?.role !== "assistant") return yield* new ClientError({ code: "NOT_FOUND" });
  const now = yield* Clock.currentTimeMillis;
  if (source.run?.assistantMessageId === reply.messageId && isThreadBusy(source, now)) {
    return yield* new ClientError({ code: "AGENT_RUN_ACTIVE", message: "Wait for this reply to finish before you fork it." });
  }

  const [messages, environment] = yield* Effect.all([
    dbRead((db) => db
      .query("messages")
      .withIndex("by_thread_created", (q) => q.eq("threadId", source.threadId).lte("createdAt", reply.createdAt))
      .collect()),
    dbRead((db) => db
      .query("threadEnvironments")
      .withIndex("by_thread_id", (q) => q.eq("threadId", source.threadId))
      .first()),
  ], { concurrency: "unbounded" });

  const threadId = crypto.randomUUID();
  const title = source.title.startsWith("Fork of ") ? source.title : `Fork of ${source.title}`;
  const forkedMessageId = crypto.randomUUID();
  for (const message of messages) {
    yield* dbWrite((db) => db.insert("messages", {
      threadId,
      projectId,
      authorId,
      messageId: message.messageId === reply.messageId ? forkedMessageId : crypto.randomUUID(),
      role: message.role,
      parts: message.parts,
      partsPieces: message.partsPieces,
      partsOpenPiece: message.partsOpenPiece,
      partsToolCallHashes: message.partsToolCallHashes,
      partsOwner: assistantPieceObjectKeys(message).length > 0 ? partsOwnerOf(message) : undefined,
      metadata: message.metadata,
      createdAt: message.createdAt,
      updatedAt: message.updatedAt,
    }));
  }
  if (environment) {
    yield* dbWrite((db) => db.insert("threadEnvironments", { threadId, projectId, ciphertext: environment.ciphertext }));
  }
  yield* dbWrite((db) => db.insert("threads", {
    threadId,
    projectId,
    authorId,
    title,
    sandboxEnvironmentVariables: source.sandboxEnvironmentVariables,
    sandboxEnvironmentRevision: source.sandboxEnvironmentRevision,
    agentProvider: source.agentProvider,
    agentModel: source.agentModel,
    agentReasoningEffort: source.agentReasoningEffort,
    agentSettings: source.agentSettings,
    createdAt: now,
    updatedAt: now,
    baseBranch: source.baseBranch,
    featureBranch: createThreadFeatureBranch(title, threadId),
    worktreeStatus: "pending",
    worktreeUpdatedAt: now,
    gitStatusInvalidatedAt: now,
    gitStatusInvalidationReason: "worktree_created",
    forkedFrom: {
      threadId: source.threadId,
      messageId: forkedMessageId,
      repliedAt: reply.updatedAt,
      branch: awaitsForkedMachine(source) ? source.forkedFrom?.branch : source.featureBranch,
    },
  }));
  return threadId;
});
