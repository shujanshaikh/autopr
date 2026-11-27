import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { deleteR2Objects } from "./r2";

type OwnedRows = {
  messages: Doc<"messages">[];
  recordings: Doc<"recordingArtifacts">[];
  gitOperations: Doc<"gitOperations">[];
};

/**
 * Deletes everything a thread owns (messages, git operations, recordings, and
 * the R2 objects behind assistant parts and recordings), then the thread.
 * Uploaded images stay: they belong to the author, and another thread's
 * messages may attach the same upload.
 */
export async function deleteThreadData(ctx: MutationCtx, thread: Doc<"threads">) {
  const [messages, gitOperations, recordings] = await Promise.all([
    ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("threadId", thread.threadId)).collect(),
    ctx.db.query("gitOperations").withIndex("by_thread_created", (q) => q.eq("threadId", thread.threadId)).collect(),
    ctx.db.query("recordingArtifacts")
      .withIndex("by_thread_recording", (q) => q.eq("threadId", thread.threadId))
      .collect(),
  ]);
  await deleteOwnedRows(ctx, { messages, recordings, gitOperations });
  await ctx.db.delete(thread._id);
}

/** Deletes a project, its threads, and everything they own (see `deleteThreadData`). */
export async function deleteProjectData(ctx: MutationCtx, project: Doc<"projects">) {
  const [messages, recordings, threads] = await Promise.all([
    ctx.db.query("messages").withIndex("by_project", (q) => q.eq("projectId", project.projectId)).collect(),
    ctx.db.query("recordingArtifacts").withIndex("by_project", (q) => q.eq("projectId", project.projectId)).collect(),
    ctx.db.query("threads")
      .withIndex("by_author_project", (q) => q.eq("authorId", project.authorId).eq("projectId", project.projectId))
      .collect(),
  ]);
  const gitOperations = (await Promise.all(threads.map((thread) =>
    ctx.db.query("gitOperations").withIndex("by_thread_created", (q) => q.eq("threadId", thread.threadId)).collect(),
  ))).flat();
  await deleteOwnedRows(ctx, { messages, recordings, gitOperations });
  await Promise.all([
    ...threads.map((thread) => ctx.db.delete(thread._id)),
    ctx.db.delete(project._id),
  ]);
}

async function deleteOwnedRows(ctx: MutationCtx, rows: OwnedRows) {
  await deleteR2Objects(ctx, [
    ...rows.messages.flatMap((message) => message.role === "assistant" && message.partsR2Key ? [message.partsR2Key] : []),
    ...rows.recordings.flatMap((recording) => recording.r2Key ? [recording.r2Key] : []),
  ]);
  await Promise.all([...rows.messages, ...rows.recordings, ...rows.gitOperations]
    .map((row) => ctx.db.delete(row._id)));
}
