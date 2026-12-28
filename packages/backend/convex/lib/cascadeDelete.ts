import { assistantPieces } from "@autopr/shared/assistant-pieces";
import { getConvexSize } from "convex/values";
import { Clock, Effect } from "effect";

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
const MIN_BATCH_BYTES = 64 * 1024;
const MAX_HOLDER_BYTES = 6 * 1024 * 1024;
const PROGRESS_INTERVAL_MS = 60_000;
export const PURGE_STALLED_MS = 5 * 60_000;
const MAX_RESTARTS_AT_ONCE = 50;
const SMALLEST_BATCH_ATTEMPT = 5;

type PurgeTarget = Doc<"purges">["target"];
type Budget = { reads: number; bytes: number; objects: number };
type Step<A> = Effect.Effect<A, ConvexFailure, MutationServices>;

const batchBudget = (attempt: number): Budget => ({
  reads: Math.max(MIN_BATCH_READS, BATCH_READS / 2 ** attempt),
  bytes: Math.max(MIN_BATCH_BYTES, BATCH_BYTES / 2 ** attempt),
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
  const unused = new Set(assistantPieces(message));
  if (unused.size === 0) return [];
  const owner = partsOwnerOf(message);
  const original = message.partsOwner ? yield* dbRead((db) => db
    .query("messages")
    .withIndex("by_thread_message_id", (q) => q.eq("threadId", owner.threadId).eq("messageId", owner.messageId))
    .first()) : null;
  for (const piece of original ? assistantPieces(original) : []) unused.delete(piece);
  let read = original ? getConvexSize(original) : 0;
  yield* dbRead(async (db) => {
    const copies = db
      .query("messages")
      .withIndex("by_parts_owner", (q) => q.eq("partsOwner.threadId", owner.threadId).eq("partsOwner.messageId", owner.messageId));
    for await (const copy of copies) {
      if (unused.size === 0) return;
      read += getConvexSize(copy);
      if (read > MAX_HOLDER_BYTES) return unused.clear();
      if (copy._id !== message._id) for (const piece of assistantPieces(copy)) unused.delete(piece);
    }
  });
  budget.bytes -= read;
  return [...unused];
});

const purgeMessages = (budget: Budget, query: (db: DatabaseReader) => AsyncIterable<Doc<"messages">>) =>
  purgeRows(budget, query, Effect.fnUntraced(function* (message) {
    const pieces = yield* unusedPieces(budget, message);
    const batch = pieces.slice(0, budget.objects);
    if (batch.length < pieces.length) {
      const deleted = new Set(batch);
      yield* dbWrite((db) => db.patch(message._id, { partsPieces: message.partsPieces?.filter((piece) => !deleted.has(piece)) }));
    } else {
      yield* dbWrite((db) => db.delete(message._id));
    }
    yield* deleteR2Objects(batch.map((piece) => assistantPieceObjectKey(message, piece)));
    budget.objects -= batch.length;
  }));

const deleteThreadRow = Effect.fnUntraced(function* (thread: Doc<"threads">) {
  const environments = yield* dbRead((db) => db
    .query("threadEnvironments")
    .withIndex("by_thread_id", (q) => q.eq("threadId", thread.threadId))
    .collect());
  for (const row of [...environments, thread]) yield* dbWrite((db) => db.delete(row._id));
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
    yield* deleteThreadRow(thread);
  })),
]);

const purgeProject = (budget: Budget, project: { authorId: string; projectId: string }) => inOrder([
  purgeProjectThreads(budget, project),
  purgeDrive(budget, project.authorId, projectDrive(project.projectId)),
  purgeRecordings(budget, (db) => db.query("recordingArtifacts").withIndex("by_project", (q) => q.eq("projectId", project.projectId))),
  purgeMessages(budget, (db) => db.query("messages").withIndex("by_project", (q) => q.eq("projectId", project.projectId))),
]);

const purgeBatch = Effect.fnUntraced(function* ({ authorId, target, attempt }: Doc<"purges">): Effect.fn.Return<PurgeTarget | null, ConvexFailure, MutationServices> {
  const budget = batchBudget(attempt);
  if ("projectId" in target) return (yield* purgeProject(budget, { authorId, projectId: target.projectId })) ? null : target;
  for (const [index, threadId] of target.threadIds.entries()) {
    if (yield* purgeThread(budget, authorId, threadId)) continue;
    return index === 0 ? target : { threadIds: target.threadIds.slice(index) };
  }
  return null;
});

const schedulePurge = (purgeId: Id<"purges">, run: number) =>
  withMutationCtx((ctx): Promise<unknown> => ctx.scheduler.runAfter(0, internal.purge.runInternal, { purgeId, run }));

export const runPurge = Effect.fnUntraced(function* (purgeId: Id<"purges">, run: number) {
  const purge = yield* dbRead((db) => db.get(purgeId));
  if (!purge) return;
  const target = yield* purgeBatch(purge);
  if (!target) return yield* dbWrite((db) => db.delete(purgeId));
  const progressedAt = yield* Clock.currentTimeMillis;
  if (progressedAt - purge.progressedAt >= PROGRESS_INTERVAL_MS) {
    yield* dbWrite((db) => db.patch(purgeId, { target, attempt: Math.max(0, purge.attempt - 1), progressedAt }));
  } else if (target !== purge.target) {
    yield* dbWrite((db) => db.patch(purgeId, { target }));
  }
  if (run === purge.run) yield* schedulePurge(purgeId, run);
});

export const restartStalledPurges = Effect.gen(function* () {
  const progressedAt = yield* Clock.currentTimeMillis;
  const stalled = yield* dbRead((db) => db
    .query("purges")
    .withIndex("by_progressed", (q) => q.lt("progressedAt", progressedAt - PURGE_STALLED_MS))
    .take(MAX_RESTARTS_AT_ONCE));
  for (const { _id, run, attempt } of stalled) {
    yield* dbWrite((db) => db.patch(_id, { run: run + 1, attempt: Math.min(attempt + 1, SMALLEST_BATCH_ATTEMPT), progressedAt }));
    yield* schedulePurge(_id, run + 1);
  }
});

const startPurge = Effect.fnUntraced(function* (authorId: string, target: PurgeTarget) {
  const progressedAt = yield* Clock.currentTimeMillis;
  yield* schedulePurge(yield* dbWrite((db) => db.insert("purges", { authorId, target, run: 0, attempt: 0, progressedAt })), 0);
});

export const deleteThreads = Effect.fnUntraced(function* (authorId: string, threads: ReadonlyArray<Doc<"threads">>) {
  for (const thread of threads) yield* deleteThreadRow(thread);
  yield* startPurge(authorId, { threadIds: threads.map((thread) => thread.threadId) });
});

export const deleteProject = Effect.fnUntraced(function* ({ _id, authorId, projectId }: Doc<"projects">) {
  const environments = yield* dbRead((db) => db
    .query("projectEnvironments")
    .withIndex("by_project_id", (q) => q.eq("projectId", projectId))
    .collect());
  for (const row of environments) yield* dbWrite((db) => db.delete(row._id));
  yield* dbWrite((db) => db.delete(_id));
  yield* startPurge(authorId, { projectId });
});
