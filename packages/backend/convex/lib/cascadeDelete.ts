import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { deleteR2Objects, uploadedImageKey } from "./r2";

type OwnedRows = {
  messages: Doc<"messages">[];
  recordings: Doc<"recordingArtifacts">[];
  gitOperations: Doc<"gitOperations">[];
};

/**
 * Deletes everything a thread owns (messages, git operations, recordings, and
 * the R2 objects behind assistant parts, recordings, and the images its
 * messages attach), then the thread.
 */
export async function deleteThreadData(ctx: MutationCtx, thread: Doc<"threads">) {
  const [messages, gitOperations, recordings] = await Promise.all([
    ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("threadId", thread.threadId)).collect(),
    ctx.db.query("gitOperations").withIndex("by_thread_created", (q) => q.eq("threadId", thread.threadId)).collect(),
    ctx.db.query("recordingArtifacts")
      .withIndex("by_thread_recording", (q) => q.eq("threadId", thread.threadId))
      .collect(),
  ]);
  await deleteOwnedRows(ctx, thread.authorId, { messages, recordings, gitOperations });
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
  await deleteOwnedRows(ctx, project.authorId, { messages, recordings, gitOperations });
  await Promise.all([
    ...threads.map((thread) => ctx.db.delete(thread._id)),
    ctx.db.delete(project._id),
  ]);
}

async function deleteOwnedRows(ctx: MutationCtx, authorId: string, rows: OwnedRows) {
  // Uploads are keyed by author, not thread; a message's file parts are the only link to them.
  const imageKeys = new Set(rows.messages
    .filter((message) => message.role === "user")
    .flatMap((message) => message.parts.map(uploadedImageKey))
    .filter((key): key is string => key !== null));
  const images = (await Promise.all([...imageKeys].map((key) =>
    ctx.db.query("uploadedImages").withIndex("by_key", (q) => q.eq("key", key)).unique(),
  ))).filter((image): image is Doc<"uploadedImages"> => image?.authorId === authorId);

  await deleteR2Objects(ctx, [
    ...rows.messages.flatMap((message) => message.role === "assistant" && message.partsR2Key ? [message.partsR2Key] : []),
    ...rows.recordings.flatMap((recording) => recording.r2Key ? [recording.r2Key] : []),
    ...images.map((image) => image.key),
  ]);
  await Promise.all([...rows.messages, ...rows.recordings, ...rows.gitOperations, ...images]
    .map((row) => ctx.db.delete(row._id)));
}
