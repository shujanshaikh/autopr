import { v } from "convex/values";
import { Clock, Effect } from "effect";

import { internalMutation, internalQuery } from "./_generated/server";
import { requireOwnedProject, requireOwnedThread } from "./lib/auth";
import { boundedError, ClientError } from "./lib/errors";
import { dbRead, dbWrite, runMutationHandler, runQueryHandler } from "./lib/functions";
import { screenshotRecordingId } from "./lib/screenshotArtifacts";

const uploadStatusValidator = v.union(
  v.literal("uploading"),
  v.literal("uploaded"),
  v.literal("failed"),
);

const findArtifact = (threadId: string, recordingId: string) =>
  dbRead((db) => db
    .query("recordingArtifacts")
    .withIndex("by_thread_recording", (q) => q.eq("threadId", threadId).eq("recordingId", recordingId))
    .first());

const findOwnedArtifact = Effect.fnUntraced(function* (
  owner: { authorId: string; projectId: string; threadId: string; recordingId: string },
) {
  const artifact = yield* findArtifact(owner.threadId, owner.recordingId);
  if (artifact && (artifact.authorId !== owner.authorId || artifact.projectId !== owner.projectId)) {
    return yield* new ClientError({ code: "UNAUTHORIZED" });
  }
  return artifact;
});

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
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId, args.authorId);
    if (thread.projectId !== args.projectId) return yield* new ClientError({ code: "UNAUTHORIZED" });
    yield* requireOwnedProject(args.projectId, args.authorId);

    const artifact = yield* findOwnedArtifact(args);

    if (!artifact) {
      return null;
    }

    return {
      status: artifact.status,
      r2Key: artifact.r2Key,
      error: artifact.error,
    };
  })),
});

export const getScreenshotKeyInternal = internalQuery({
  args: {
    threadId: v.string(),
    screenshotId: v.string(),
  },
  returns: v.union(v.string(), v.null()),
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const thread = yield* dbRead((db) => db.query("threads").withIndex("by_thread_id", (q) => q.eq("threadId", args.threadId)).unique());
    const artifact = thread && (yield* findArtifact(args.threadId, screenshotRecordingId(args.screenshotId)));
    return artifact?.status === "uploaded" && artifact.r2Key ? artifact.r2Key : null;
  })),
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
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const thread = yield* requireOwnedThread(args.threadId, args.authorId);
    if (thread.projectId !== args.projectId) return yield* new ClientError({ code: "UNAUTHORIZED" });
    const now = yield* Clock.currentTimeMillis;
    const existing = yield* findOwnedArtifact(args);

    if (existing) {
      if (existing.status === "uploaded" && existing.r2Key) {
        return { r2Key: existing.r2Key, status: "uploaded" as const, uploadAttemptId: undefined };
      }

      yield* dbWrite((db) => db.patch(existing._id, {
        r2Key: existing.r2Key ?? args.r2Key,
        sourceFileName: args.sourceFileName ?? existing.sourceFileName,
        contentType: args.contentType ?? existing.contentType,
        sizeBytes: args.sizeBytes ?? existing.sizeBytes,
        durationSeconds: args.durationSeconds ?? existing.durationSeconds,
        status: "uploading",
        error: undefined,
        updatedAt: now,
        uploadAttemptId: args.uploadAttemptId,
      }));

      return {
        r2Key: existing.r2Key ?? args.r2Key,
        status: "uploading" as const,
        uploadAttemptId: args.uploadAttemptId,
      };
    }

    yield* dbWrite((db) => db.insert("recordingArtifacts", {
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
    }));

    return { r2Key: args.r2Key, status: "uploading" as const, uploadAttemptId: args.uploadAttemptId };
  })),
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
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const artifact = yield* findOwnedArtifact(args);

    if (!artifact) return { applied: false, deleted: true };
    if (artifact.status !== "uploading" || artifact.uploadAttemptId !== args.uploadAttemptId) {
      return { applied: false };
    }

    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(artifact._id, {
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
    }));

    return { applied: true };
  })),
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
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const artifact = yield* findOwnedArtifact(args);

    if (!artifact) return { deleted: true };
    if (artifact.status !== "uploading" || artifact.uploadAttemptId !== args.uploadAttemptId) {
      return { deleted: false };
    }

    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.patch(artifact._id, {
      status: "failed",
      error: boundedError(args.error),
      updatedAt: now,
      uploadAttemptId: undefined,
    }));

    return { deleted: false };
  })),
});
