import { assistantPieces } from "@autopr/shared/assistant-pieces";
import { getConvexSize, type Infer, v } from "convex/values";
import { Effect } from "effect";

import { internal } from "../_generated/api";
import type { Doc, Id, TableNames } from "../_generated/dataModel";
import type { DatabaseReader } from "../_generated/server";
import { assistantPieceObjectKey, partsOwnerOf } from "./assistantPieces";
import { deleteDriveRow, pilotDrive, projectDrive } from "./drive";
import type { ConvexFailure } from "./errors";
import { dbRead, dbWrite, type MutationServices, withMutationCtx } from "./functions";
import { deleteR2Objects } from "./r2";

const BATCH_READS = 500;
const MIN_BATCH_READS = 20;
const BATCH_BYTES = 2 * 1024 * 1024;
const BATCH_OBJECTS = 40;
const RETRY_DELAY_MS = 60_000;
const MAX_RETRY_DELAY_MS = 24 * 60 * 60_000;
const BACKUP_DELAY_FACTOR = 5;

export const purgeTargetValidator = v.union(
  v.object({ authorId: v.string(), threadIds: v.array(v.string()) }),
  v.object({ authorId: v.string(), projectId: v.string() }),
);
export type PurgeTarget = Infer<typeof purgeTargetValidator>;

type Budget = { reads: number; bytes: number; objects: number };
type Step<A> = Effect.Effect<A, ConvexFailure, MutationServices>;

const batchBudget = (attempt: number): Budget => ({
  reads: Math.max(MIN_BATCH_READS, BATCH_READS / 2 ** attempt),
  bytes: BATCH_BYTES / 2 ** attempt,
  objects: Math.max(1, Math.floor(BATCH_OBJECTS / 2 ** attempt)),
});

const purgeRows = Effect.fnUntraced(function* <Row extends { _id: Id<TableNames> }>(
  budget: Budget,
  query: (db: DatabaseReader) => AsyncIterable<Row>,
  remove: (row: Row) => Step<unknown> = (row) => dbWrite((db) => db.delete(row._id)),
) {
  const rows = yield* dbRead(async (db) => query(db)[Symbol.asyncIterator]());
  budget.reads -= 1;
  while (budget.reads > 0 && budget.bytes > 0 && budget.objects > 0) {
    const next = yield* dbRead(() => rows.next());
    if (next.done) return true;
    budget.reads -= 1;
    yield* remove(next.value);
    budget.bytes -= getConvexSize(next.value);
  }
  yield* dbRead(async () => rows.return?.());
  return false;
});

const inOrder = Effect.fnUntraced(function* (steps: ReadonlyArray<Step<boolean>>) {
  for (const step of steps) {
    if (!(yield* step)) return false;
  }
  return true;
});

const purgeDrive = (budget: Budget, authorId: string, drive: string) => {
  const remove = (row: Doc<"driveFiles" | "driveVersions">) =>
    Effect.map(deleteDriveRow(row), (objects) => { budget.objects -= objects; });
  return inOrder([
    purgeRows(budget, (db) => db
      .query("driveFiles")
      .withIndex("by_author_drive_path", (q) => q.eq("authorId", authorId).eq("drive", drive)), remove),
    purgeRows(budget, (db) => db
      .query("driveVersions")
      .withIndex("by_author_drive_created", (q) => q.eq("authorId", authorId).eq("drive", drive)), remove),
  ]);
};

const purgeGitOperations = (budget: Budget, threadId: string) =>
  purgeRows(budget, (db) => db
    .query("gitOperations")
    .withIndex("by_thread_created", (q) => q.eq("threadId", threadId)));

const purgeRecordings = (budget: Budget, query: (db: DatabaseReader) => AsyncIterable<Doc<"recordingArtifacts">>) =>
  purgeRows(budget, query, Effect.fnUntraced(function* (recording) {
    yield* dbWrite((db) => db.delete(recording._id));
    if (!recording.r2Key) return;
    yield* deleteR2Objects([recording.r2Key]);
    budget.objects -= 1;
  }));

const unusedPieces = Effect.fnUntraced(function* (budget: Budget, message: Doc<"messages">) {
  const pieces = assistantPieces(message);
  if (pieces.length === 0) return pieces;
  const owner = partsOwnerOf(message);
  const [copies, original] = yield* Effect.all([
    dbRead((db) => db
      .query("messages")
      .withIndex("by_parts_owner", (q) => q.eq("partsOwner.threadId", owner.threadId).eq("partsOwner.messageId", owner.messageId))
      .take(2)),
    dbRead((db) => db
      .query("messages")
      .withIndex("by_thread_message_id", (q) => q.eq("threadId", owner.threadId).eq("messageId", owner.messageId))
      .first()),
  ], { concurrency: "unbounded" });
  const holders = original ? [...copies, original] : copies;
  budget.bytes -= holders.reduce((total, holder) => total + getConvexSize(holder), 0);
  return holders.some((holder) => holder._id !== message._id) ? [] : pieces;
});

const purgeMessages = (budget: Budget, query: (db: DatabaseReader) => AsyncIterable<Doc<"messages">>) =>
  purgeRows(budget, query, Effect.fnUntraced(function* (message) {
    const pieces = yield* unusedPieces(budget, message);
    const batch = pieces.slice(0, budget.objects);
    if (batch.length < pieces.length) {
      yield* dbWrite((db) => db.patch(message._id, { partsPieces: message.partsPieces?.slice(batch.length) }));
    } else {
      yield* dbWrite((db) => db.delete(message._id));
    }
    yield* deleteR2Objects(batch.map((piece) => assistantPieceObjectKey(message, piece)));
    budget.objects -= batch.length;
  }));

const deleteThreadRow = Effect.fnUntraced(function* (thread: Doc<"threads">) {
  const [environments, latestUserMessage] = yield* Effect.all([
    dbRead((db) => db.query("threadEnvironments").withIndex("by_thread_id", (q) => q.eq("threadId", thread.threadId)).collect()),
    dbRead((db) => db
      .query("messages")
      .withIndex("by_thread_role_created", (q) => q.eq("threadId", thread.threadId).eq("role", "user"))
      .order("desc")
      .first()),
  ], { concurrency: "unbounded" });
  for (const row of [...environments, thread]) yield* dbWrite((db) => db.delete(row._id));
  if (latestUserMessage) yield* dbWrite((db) => db.patch(latestUserMessage._id, { authorId: "" }));
  return latestUserMessage ? getConvexSize(latestUserMessage) : 0;
});

const purgeThread = (budget: Budget, authorId: string, threadId: string) => inOrder([
  purgeDrive(budget, authorId, pilotDrive(threadId)),
  purgeRecordings(budget, (db) => db.query("recordingArtifacts").withIndex("by_thread_recording", (q) => q.eq("threadId", threadId))),
  purgeGitOperations(budget, threadId),
  purgeMessages(budget, (db) => db.query("messages").withIndex("by_thread_created", (q) => q.eq("threadId", threadId))),
]);

const purgeProjectThreads = (budget: Budget, { authorId, projectId }: { authorId: string; projectId: string }) => inOrder([
  purgeRows(budget, (db) => db
    .query("threadEnvironments")
    .withIndex("by_project_id", (q) => q.eq("projectId", projectId))),
  purgeRows(budget, (db) => db
    .query("threads")
    .withIndex("by_author_project", (q) => q.eq("authorId", authorId).eq("projectId", projectId)),
  Effect.fnUntraced(function* (thread) {
    if (thread.pilot && !(yield* purgeDrive(budget, authorId, pilotDrive(thread.threadId)))) return;
    if (!(yield* purgeGitOperations(budget, thread.threadId))) return;
    budget.reads -= 1;
    budget.bytes -= yield* deleteThreadRow(thread);
  })),
]);

const purgeProject = (budget: Budget, project: { authorId: string; projectId: string }) => inOrder([
  purgeProjectThreads(budget, project),
  purgeDrive(budget, project.authorId, projectDrive(project.projectId)),
  purgeRecordings(budget, (db) => db.query("recordingArtifacts").withIndex("by_project", (q) => q.eq("projectId", project.projectId))),
  purgeMessages(budget, (db) => db.query("messages").withIndex("by_project", (q) => q.eq("projectId", project.projectId))),
]);

export const purgeBatch = Effect.fnUntraced(function* (target: PurgeTarget, attempt: number) {
  const budget = batchBudget(attempt);
  if ("projectId" in target) return (yield* purgeProject(budget, target)) ? null : target;
  for (const [index, threadId] of target.threadIds.entries()) {
    if (!(yield* purgeThread(budget, target.authorId, threadId))) return { ...target, threadIds: target.threadIds.slice(index) };
  }
  return null;
});

export const watchPurge = Effect.fnUntraced(function* (jobId: Id<"_scheduled_functions">, target: PurgeTarget, attempt: number) {
  const retryDelay = Math.min(MAX_RETRY_DELAY_MS, RETRY_DELAY_MS * 2 ** attempt);
  const watch = (watched: Id<"_scheduled_functions">, delay: number) =>
    withMutationCtx((ctx): Promise<Id<"_scheduled_functions">> =>
      ctx.scheduler.runAfter(delay, internal.purge.retryInternal, { jobId: watched, target, attempt }));
  const watcherId = yield* watch(jobId, retryDelay);
  yield* watch(watcherId, retryDelay * BACKUP_DELAY_FACTOR);
});

export const schedulePurge = Effect.fnUntraced(function* (target: PurgeTarget, attempt = 0) {
  const jobId = yield* withMutationCtx((ctx): Promise<Id<"_scheduled_functions">> =>
    ctx.scheduler.runAfter(0, internal.purge.runInternal, { target, attempt }));
  yield* watchPurge(jobId, target, attempt);
});

export const deleteThreads = Effect.fnUntraced(function* (authorId: string, threads: ReadonlyArray<Doc<"threads">>) {
  for (const thread of threads) yield* deleteThreadRow(thread);
  yield* schedulePurge({ authorId, threadIds: threads.map((thread) => thread.threadId) });
});

export const deleteProject = Effect.fnUntraced(function* (project: Doc<"projects">) {
  const target = { authorId: project.authorId, projectId: project.projectId };
  const environments = yield* dbRead((db) => db
    .query("projectEnvironments")
    .withIndex("by_project_id", (q) => q.eq("projectId", project.projectId))
    .collect());
  for (const row of [...environments, project]) yield* dbWrite((db) => db.delete(row._id));
  yield* purgeProjectThreads(batchBudget(0), target);
  yield* schedulePurge(target);
});
