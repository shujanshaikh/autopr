import { ConvexError, v } from "convex/values";

import { internalMutation, internalQuery, type QueryCtx } from "./_generated/server";
import { requireOwnedProject, requireOwnedThread } from "./lib/auth";
import { boundedError } from "./lib/errors";
import { screenshotRecordingId } from "./lib/screenshotArtifacts";

const uploadStatusValidator = v.union(
  v.literal("uploading"),
  v.literal("uploaded"),
  v.literal("failed"),
);

function findArtifact(ctx: Pick<QueryCtx, "db">, threadId: string, recordingId: string) {
  return ctx.db
    .query("recordingArtifacts")
    .withIndex("by_thread_recording", (q) => q.eq("threadId", threadId).eq("recordingId", recordingId))
    .first();
}

async function findOwnedArtifact(
  ctx: Pick<QueryCtx, "db">,
  owner: { authorId: string; projectId: string; threadId: string; recordingId: string },
) {
  const artifact = await findArtifact(ctx, owner.threadId, owner.recordingId);
  if (artifact && (artifact.authorId !== owner.authorId || artifact.projectId !== owner.projectId)) {
    throw new ConvexError({ code: "UNAUTHORIZED" });
  }
  return artifact;
}

export const getForUploadInternal = internalQuery({
  args: {
    authorId: v.string(),
    projectId: v.string(),
    threadId: v.string(),
    recordingId: v.string(),
  },
  returns: v.union(
    v.object({
      status: uploadStatusValidator,
      r2Key: v.optional(v.string()),
      error: v.optional(v.string()),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId, args.authorId);
    if (thread.projectId !== args.projectId) throw new ConvexError({ code: "UNAUTHORIZED" });
    await requireOwnedProject(ctx, args.projectId, args.authorId);

    const artifact = await findOwnedArtifact(ctx, args);

    if (!artifact) {
      return null;
    }

    return {
      status: artifact.status,
      r2Key: artifact.r2Key,
      error: artifact.error,
    };
  },
});

export const getScreenshotKeyInternal = internalQuery({
  args: {
    threadId: v.string(),
    screenshotId: v.string(),
  },
  returns: v.union(v.string(), v.null()),
  handler: async (ctx, args) => {
    const artifact = await findArtifact(ctx, args.threadId, screenshotRecordingId(args.screenshotId));
    return artifact?.status === "uploaded" && artifact.r2Key ? artifact.r2Key : null;
  },
});

export const markUploadingInternal = internalMutation({
  args: {
    authorId: v.string(),
    projectId: v.string(),
    threadId: v.string(),
    recordingId: v.string(),
    r2Key: v.string(),
    sourceFileName: v.optional(v.string()),
    contentType: v.optional(v.string()),
    sizeBytes: v.optional(v.number()),
    durationSeconds: v.optional(v.number()),
    uploadAttemptId: v.string(),
  },
  returns: v.object({
    r2Key: v.string(),
    status: uploadStatusValidator,
    uploadAttemptId: v.optional(v.string()),
  }),
  handler: async (ctx, args) => {
    const thread = await requireOwnedThread(ctx, args.threadId, args.authorId);
    if (thread.projectId !== args.projectId) throw new ConvexError({ code: "UNAUTHORIZED" });
    const now = Date.now();
    const existing = await findOwnedArtifact(ctx, args);

    if (existing) {
      if (existing.status === "uploaded" && existing.r2Key) {
        return { r2Key: existing.r2Key, status: "uploaded" as const, uploadAttemptId: undefined };
      }

      await ctx.db.patch(existing._id, {
        r2Key: existing.r2Key ?? args.r2Key,
        sourceFileName: args.sourceFileName ?? existing.sourceFileName,
        contentType: args.contentType ?? existing.contentType,
        sizeBytes: args.sizeBytes ?? existing.sizeBytes,
        durationSeconds: args.durationSeconds ?? existing.durationSeconds,
        status: "uploading",
        error: undefined,
        updatedAt: now,
        uploadAttemptId: args.uploadAttemptId,
      });

      return {
        r2Key: existing.r2Key ?? args.r2Key,
        status: "uploading" as const,
        uploadAttemptId: args.uploadAttemptId,
      };
    }

    await ctx.db.insert("recordingArtifacts", {
      authorId: args.authorId,
      projectId: args.projectId,
      threadId: args.threadId,
      recordingId: args.recordingId,
      r2Key: args.r2Key,
      sourceFileName: args.sourceFileName,
      contentType: args.contentType,
      sizeBytes: args.sizeBytes,
      durationSeconds: args.durationSeconds,
      status: "uploading",
      createdAt: now,
      updatedAt: now,
      uploadAttemptId: args.uploadAttemptId,
    });

    return { r2Key: args.r2Key, status: "uploading" as const, uploadAttemptId: args.uploadAttemptId };
  },
});

export const markUploadedInternal = internalMutation({
  args: {
    authorId: v.string(),
    projectId: v.string(),
    threadId: v.string(),
    recordingId: v.string(),
    r2Key: v.string(),
    sourceFileName: v.optional(v.string()),
    contentType: v.optional(v.string()),
    sizeBytes: v.optional(v.number()),
    durationSeconds: v.optional(v.number()),
    uploadAttemptId: v.string(),
  },
  returns: v.object({ applied: v.boolean(), deleted: v.optional(v.boolean()) }),
  handler: async (ctx, args) => {
    const artifact = await findOwnedArtifact(ctx, args);

    if (!artifact) return { applied: false, deleted: true };
    if (artifact.status !== "uploading" || artifact.uploadAttemptId !== args.uploadAttemptId) {
      return { applied: false };
    }

    const now = Date.now();
    await ctx.db.patch(artifact._id, {
      r2Key: args.r2Key,
      sourceFileName: args.sourceFileName ?? artifact.sourceFileName,
      contentType: args.contentType ?? artifact.contentType,
      sizeBytes: args.sizeBytes ?? artifact.sizeBytes,
      durationSeconds: args.durationSeconds ?? artifact.durationSeconds,
      status: "uploaded",
      error: undefined,
      uploadedAt: now,
      updatedAt: now,
      uploadAttemptId: undefined,
    });

    return { applied: true };
  },
});

export const markFailedInternal = internalMutation({
  args: {
    authorId: v.string(),
    projectId: v.string(),
    threadId: v.string(),
    recordingId: v.string(),
    uploadAttemptId: v.string(),
    error: v.string(),
  },
  returns: v.object({ deleted: v.boolean() }),
  handler: async (ctx, args) => {
    const artifact = await findOwnedArtifact(ctx, args);

    if (!artifact) return { deleted: true };
    if (artifact.status !== "uploading" || artifact.uploadAttemptId !== args.uploadAttemptId) {
      return { deleted: false };
    }

    await ctx.db.patch(artifact._id, {
      status: "failed",
      error: boundedError(args.error),
      updatedAt: Date.now(),
      uploadAttemptId: undefined,
    });

    return { deleted: false };
  },
});
