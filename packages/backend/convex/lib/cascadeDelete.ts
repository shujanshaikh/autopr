import { Effect } from "effect";

import type { Doc } from "../_generated/dataModel";
import { assistantPieceObjectKeys } from "./assistantPieces";
import { pilotDrive, deleteDriveData, projectDrive } from "./drive";
import { dbRead, dbWrite } from "./functions";
import { deleteR2Objects } from "./r2";

type OwnedRows = {
  messages: Doc<"messages">[];
  subAgents: Doc<"subAgents">[];
  recordings: Doc<"recordingArtifacts">[];
  gitOperations: Doc<"gitOperations">[];
};

type Row = { _id: Doc<"threads" | "messages" | "subAgents" | "recordingArtifacts" | "gitOperations" | "projectEnvironments" | "threadEnvironments" | "projects">["_id"] };

const deleteRows = (rows: ReadonlyArray<Row>) =>
  Effect.forEach(rows, (row) => dbWrite((db) => db.delete(row._id)), { concurrency: "unbounded", discard: true });

const threadGitOperations = (threadId: string) =>
  dbRead((db) => db.query("gitOperations").withIndex("by_thread_created", (q) => q.eq("threadId", threadId)).collect());

export const deleteThreadData = Effect.fnUntraced(function* (thread: Doc<"threads">) {
  const [messages, subAgents, gitOperations, recordings, environments] = yield* Effect.all([
    dbRead((db) => db.query("messages").withIndex("by_thread", (q) => q.eq("threadId", thread.threadId)).collect()),
    dbRead((db) => db.query("subAgents").withIndex("by_thread_tool_call", (q) => q.eq("threadId", thread.threadId)).collect()),
    threadGitOperations(thread.threadId),
    dbRead((db) => db.query("recordingArtifacts").withIndex("by_thread_recording", (q) => q.eq("threadId", thread.threadId)).collect()),
    dbRead((db) => db.query("threadEnvironments").withIndex("by_thread_id", (q) => q.eq("threadId", thread.threadId)).collect()),
  ], { concurrency: "unbounded" });
  yield* deleteOwnedRows({ messages, subAgents, recordings, gitOperations });
  yield* deleteRows([...environments, thread]);
});

export const deleteProjectData = Effect.fnUntraced(function* (project: Doc<"projects">) {
  const [messages, subAgents, recordings, threads, environments, threadEnvironments] = yield* Effect.all([
    dbRead((db) => db.query("messages").withIndex("by_project", (q) => q.eq("projectId", project.projectId)).collect()),
    dbRead((db) => db.query("subAgents").withIndex("by_project", (q) => q.eq("projectId", project.projectId)).collect()),
    dbRead((db) => db.query("recordingArtifacts").withIndex("by_project", (q) => q.eq("projectId", project.projectId)).collect()),
    dbRead((db) => db.query("threads")
      .withIndex("by_author_project", (q) => q.eq("authorId", project.authorId).eq("projectId", project.projectId))
      .collect()),
    dbRead((db) => db.query("projectEnvironments").withIndex("by_project_id", (q) => q.eq("projectId", project.projectId)).collect()),
    dbRead((db) => db.query("threadEnvironments").withIndex("by_project_id", (q) => q.eq("projectId", project.projectId)).collect()),
  ], { concurrency: "unbounded" });
  const gitOperations = (yield* Effect.forEach(threads, (thread) => threadGitOperations(thread.threadId), { concurrency: "unbounded" })).flat();
  yield* deleteOwnedRows({ messages, subAgents, recordings, gitOperations });
  yield* deleteDriveData(project.authorId, projectDrive(project.projectId));
  for (const thread of threads) {
    if (thread.pilot) yield* deleteDriveData(project.authorId, pilotDrive(thread.threadId));
  }
  yield* deleteRows([...threads, ...environments, ...threadEnvironments, project]);
});

const deleteOwnedRows = Effect.fnUntraced(function* (rows: OwnedRows) {
  yield* deleteR2Objects([
    ...rows.messages.flatMap((message) => assistantPieceObjectKeys(message)),
    ...rows.recordings.flatMap((recording) => recording.r2Key ? [recording.r2Key] : []),
  ]);
  yield* deleteRows([...rows.messages, ...rows.subAgents, ...rows.recordings, ...rows.gitOperations]);
});
