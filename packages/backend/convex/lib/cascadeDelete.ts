import { Effect } from "effect";

import type { Doc } from "../_generated/dataModel";
import { assistantPieceObjectKeys, partsOwnerOf } from "./assistantPieces";
import { pilotDrive, deleteDriveData, projectDrive } from "./drive";
import { dbRead, dbWrite } from "./functions";
import { deleteR2Objects } from "./r2";
import { partsSharedWithForks } from "./threadFork";

type OwnedRows = {
  messages: Doc<"messages">[];
  recordings: Doc<"recordingArtifacts">[];
  gitOperations: Doc<"gitOperations">[];
};

type Row = { _id: Doc<"threads" | "messages" | "recordingArtifacts" | "gitOperations" | "projectEnvironments" | "threadEnvironments" | "projects">["_id"] };

const deleteRows = (rows: ReadonlyArray<Row>) =>
  Effect.forEach(rows, (row) => dbWrite((db) => db.delete(row._id)), { concurrency: "unbounded", discard: true });

const threadGitOperations = (threadId: string) =>
  dbRead((db) => db.query("gitOperations").withIndex("by_thread_created", (q) => q.eq("threadId", threadId)).collect());

export const deleteThreadData = Effect.fnUntraced(function* (thread: Doc<"threads">) {
  const [messages, gitOperations, recordings, environments] = yield* Effect.all([
    dbRead((db) => db.query("messages").withIndex("by_thread", (q) => q.eq("threadId", thread.threadId)).collect()),
    threadGitOperations(thread.threadId),
    dbRead((db) => db.query("recordingArtifacts").withIndex("by_thread_recording", (q) => q.eq("threadId", thread.threadId)).collect()),
    dbRead((db) => db.query("threadEnvironments").withIndex("by_thread_id", (q) => q.eq("threadId", thread.threadId)).collect()),
  ], { concurrency: "unbounded" });
  yield* deleteOwnedRows({ messages, recordings, gitOperations });
  yield* deleteRows([...environments, thread]);
});

export const deleteProjectData = Effect.fnUntraced(function* (project: Doc<"projects">) {
  const [messages, recordings, threads, environments, threadEnvironments] = yield* Effect.all([
    dbRead((db) => db.query("messages").withIndex("by_project", (q) => q.eq("projectId", project.projectId)).collect()),
    dbRead((db) => db.query("recordingArtifacts").withIndex("by_project", (q) => q.eq("projectId", project.projectId)).collect()),
    dbRead((db) => db.query("threads")
      .withIndex("by_author_project", (q) => q.eq("authorId", project.authorId).eq("projectId", project.projectId))
      .collect()),
    dbRead((db) => db.query("projectEnvironments").withIndex("by_project_id", (q) => q.eq("projectId", project.projectId)).collect()),
    dbRead((db) => db.query("threadEnvironments").withIndex("by_project_id", (q) => q.eq("projectId", project.projectId)).collect()),
  ], { concurrency: "unbounded" });
  const gitOperations = (yield* Effect.forEach(threads, (thread) => threadGitOperations(thread.threadId), { concurrency: "unbounded" })).flat();
  yield* deleteOwnedRows({ messages, recordings, gitOperations });
  yield* deleteDriveData(project.authorId, projectDrive(project.projectId));
  for (const thread of threads) {
    if (thread.pilot) yield* deleteDriveData(project.authorId, pilotDrive(thread.threadId));
  }
  yield* deleteRows([...threads, ...environments, ...threadEnvironments, project]);
});

const unusedPieceKeys = Effect.fnUntraced(function* (deleted: Doc<"messages">) {
  const keys = assistantPieceObjectKeys(deleted);
  if (keys.length === 0) return keys;
  const owner = partsOwnerOf(deleted);
  if (yield* partsSharedWithForks(owner)) return [];
  if (!deleted.partsOwner) return keys;
  const original = yield* dbRead((db) => db
    .query("messages")
    .withIndex("by_thread_message_id", (q) => q.eq("threadId", owner.threadId).eq("messageId", owner.messageId))
    .first());
  return original ? [] : keys;
});

const deleteOwnedRows = Effect.fnUntraced(function* (rows: OwnedRows) {
  yield* deleteRows([...rows.messages, ...rows.recordings, ...rows.gitOperations]);
  yield* deleteR2Objects([
    ...(yield* Effect.forEach(rows.messages, unusedPieceKeys, { concurrency: "unbounded" })).flat(),
    ...rows.recordings.flatMap((recording) => recording.r2Key ? [recording.r2Key] : []),
  ]);
});
