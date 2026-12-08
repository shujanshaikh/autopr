import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { pilotDrive, deleteDriveData, projectDrive } from "./drive";
import { deleteR2Objects } from "./r2";

type OwnedRows = {
  messages: Doc<"messages">[];
  recordings: Doc<"recordingArtifacts">[];
  gitOperations: Doc<"gitOperations">[];
};

export async function deleteThreadData(ctx: MutationCtx, thread: Doc<"threads">) {
  const [messages, gitOperations, recordings, environments, automations] = await Promise.all([
    ctx.db.query("messages").withIndex("by_thread", (q) => q.eq("threadId", thread.threadId)).collect(),
    ctx.db.query("gitOperations").withIndex("by_thread_created", (q) => q.eq("threadId", thread.threadId)).collect(),
    ctx.db.query("recordingArtifacts")
      .withIndex("by_thread_recording", (q) => q.eq("threadId", thread.threadId))
      .collect(),
    ctx.db.query("threadEnvironments").withIndex("by_thread_id", (q) => q.eq("threadId", thread.threadId)).collect(),
    ctx.db.query("automations").withIndex("by_thread", (q) => q.eq("threadId", thread.threadId)).collect(),
  ]);
  await deleteOwnedRows(ctx, { messages, recordings, gitOperations });
  await Promise.all([...[...environments, ...automations].map((row) => ctx.db.delete(row._id)), ctx.db.delete(thread._id)]);
}

export async function deleteProjectData(ctx: MutationCtx, project: Doc<"projects">) {
  const [messages, recordings, threads, environments, threadEnvironments, automations] = await Promise.all([
    ctx.db.query("messages").withIndex("by_project", (q) => q.eq("projectId", project.projectId)).collect(),
    ctx.db.query("recordingArtifacts").withIndex("by_project", (q) => q.eq("projectId", project.projectId)).collect(),
    ctx.db.query("threads")
      .withIndex("by_author_project", (q) => q.eq("authorId", project.authorId).eq("projectId", project.projectId))
      .collect(),
    ctx.db.query("projectEnvironments").withIndex("by_project_id", (q) => q.eq("projectId", project.projectId)).collect(),
    ctx.db.query("threadEnvironments").withIndex("by_project_id", (q) => q.eq("projectId", project.projectId)).collect(),
    ctx.db.query("automations").withIndex("by_project", (q) => q.eq("projectId", project.projectId)).collect(),
  ]);
  const gitOperations = (await Promise.all(threads.map((thread) =>
    ctx.db.query("gitOperations").withIndex("by_thread_created", (q) => q.eq("threadId", thread.threadId)).collect(),
  ))).flat();
  await deleteOwnedRows(ctx, { messages, recordings, gitOperations });
  await deleteDriveData(ctx, project.authorId, projectDrive(project.projectId));
  for (const thread of threads) {
    if (thread.pilot) await deleteDriveData(ctx, project.authorId, pilotDrive(thread.threadId));
  }
  await Promise.all([
    ...threads.map((thread) => ctx.db.delete(thread._id)),
    ...[...environments, ...threadEnvironments, ...automations].map((row) => ctx.db.delete(row._id)),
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
