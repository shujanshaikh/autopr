import { isThreadBusy } from "@autopr/shared/thread-run";
import { Clock, Effect } from "effect";

import type { Doc } from "../_generated/dataModel";
import { assistantPieceObjectKeys, partsOwnerOf } from "./assistantPieces";
import { findOwnedThread, requireOwnedProject, requireOwnedThread } from "./auth";
import { ClientError } from "./errors";
import { dbRead, dbWrite } from "./functions";
import { hasOwnMachine } from "./subagent";
import { threadMachineTarget } from "./threadMachine";
import { awaitsForkedMachine, createThreadFeatureBranch, readyThreadWorktree, resolveThreadBaseBranch } from "./threadWorktree";

const TITLE_PREFIX = "Fork of ";
const MAX_FORK_TITLE_LENGTH = 200;

const forkTitle = (title: string) =>
  (title.startsWith(TITLE_PREFIX) ? title : `${TITLE_PREFIX}${title}`).slice(0, MAX_FORK_TITLE_LENGTH);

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
  const project = yield* requireOwnedProject(projectId, authorId);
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

  const [messages, laterTurn, environment] = yield* Effect.all([
    dbRead((db) => db
      .query("messages")
      .withIndex("by_thread_created", (q) => q.eq("threadId", source.threadId).lte("createdAt", reply.createdAt))
      .collect()),
    dbRead((db) => db
      .query("messages")
      .withIndex("by_thread_created", (q) => q.eq("threadId", source.threadId).gt("createdAt", reply.createdAt))
      .first()),
    dbRead((db) => db
      .query("threadEnvironments")
      .withIndex("by_thread_id", (q) => q.eq("threadId", source.threadId))
      .first()),
  ], { concurrency: "unbounded" });

  const threadId = crypto.randomUUID();
  const title = forkTitle(source.title);
  let forkedMessageId = "";
  for (const message of messages) {
    const messageId = crypto.randomUUID();
    if (message.messageId === reply.messageId) forkedMessageId = messageId;
    yield* dbWrite((db) => db.insert("messages", {
      threadId,
      projectId,
      authorId,
      messageId,
      role: message.role,
      parts: message.parts,
      partsPieces: message.partsPieces,
      partsOpenPiece: message.partsOpenPiece,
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
    baseBranch: resolveThreadBaseBranch(source, project),
    featureBranch: createThreadFeatureBranch(title, threadId),
    worktreeStatus: "pending",
    worktreeUpdatedAt: now,
    gitStatusInvalidatedAt: now,
    gitStatusInvalidationReason: "worktree_created",
    forkedFrom: {
      threadId: source.threadId,
      messageId: forkedMessageId,
      repliedAt: reply.updatedAt,
      laterTurns: laterTurn !== null,
      branch: awaitsForkedMachine(source) ? source.forkedFrom?.branch : source.featureBranch,
    },
  }));
  return threadId;
});
