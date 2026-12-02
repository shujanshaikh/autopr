"use node";

import { Sandboxes, type SandboxError } from "@autopr/agent/sandbox";
import { Context, Effect, Layer, Schema } from "effect";

import { internal } from "../_generated/api";
import { type ActionContext, runMutation, runQuery } from "./action";
import { ClientError, type ConvexFailure, errorMessage, thrownMessage } from "./errors";
import { type R2Error, R2Storage, safeObjectKeySegment } from "./r2";
import {
  artifactsDirectory,
  MAX_PR_SCREENSHOT_BYTES,
  screenshotRecordingId,
  selectScreenshots,
} from "./screenshotArtifacts";

type ArtifactKey = { authorId: string; projectId: string; threadId: string; recordingId: string };

export class RecordingUploadError extends Schema.TaggedError<RecordingUploadError>()("RecordingUploadError", {
  message: Schema.String,
}) {}

const sandboxCall = <A>(evaluate: () => Promise<A>) => Effect.tryPromise({
  try: evaluate,
  catch: (cause) => new RecordingUploadError({ message: errorMessage(cause) }),
});

export type RecordingUploadFailure = ClientError | ConvexFailure | SandboxError | R2Error | RecordingUploadError;

function safeFileName(fileName: string) {
  return fileName.trim().replace(/[^a-zA-Z0-9._ -]/g, "_").slice(0, 180) || "screenshot";
}

function contentDisposition(fileName: string) {
  const fallback = fileName.replace(/["\\\r\n]/g, "_");
  return `inline; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

function screenshotObjectKey(authorId: string, threadId: string, screenshotId: string) {
  return ["screenshots", safeObjectKeySegment(authorId), safeObjectKeySegment(threadId), screenshotId].join("/");
}

export class RecordingUploads extends Context.Service<RecordingUploads, {
  uploadScreenshots(
    authorId: string,
    workspace: { projectId: string; threadId: string; worktreePath: string },
  ): Effect.Effect<ReadonlyArray<{ fileName: string; screenshotId: string }>, RecordingUploadFailure, ActionContext>;
}>()("@autopr/backend/RecordingUploads") {
  static readonly layer: Layer.Layer<RecordingUploads, never, Sandboxes | R2Storage> =
    Layer.effect(RecordingUploads, Effect.gen(function* () {
    const sandboxes = yield* Sandboxes;
    const storage = yield* R2Storage;

    const storeArtifact = Effect.fnUntraced(function* (
      artifactKey: ArtifactKey,
      artifact: { r2Key: string; fileName: string; contentType: string; sizeBytes?: number; durationSeconds?: number },
      readSource: Effect.Effect<{ blob: Blob; sizeBytes: number }, RecordingUploadFailure>,
    ) {
      const { r2Key, fileName, contentType, durationSeconds } = artifact;
      const uploadAttemptId = crypto.randomUUID();
      const uploadState = yield* runMutation(internal.recordingArtifacts.markUploadingInternal, {
        ...artifactKey,
        r2Key,
        sourceFileName: fileName,
        contentType,
        sizeBytes: artifact.sizeBytes,
        durationSeconds,
        uploadAttemptId,
      });
      if (uploadState.status === "uploaded") return uploadState.r2Key;

      return yield* Effect.gen(function* () {
        const { blob, sizeBytes } = yield* readSource;
        yield* storage.store(r2Key, blob, {
          type: contentType,
          disposition: contentDisposition(fileName),
          cacheControl: "private, max-age=3600",
        }).pipe(Effect.catchTag("R2ObjectExists", () => Effect.void));

        const completion = yield* runMutation(internal.recordingArtifacts.markUploadedInternal, {
          ...artifactKey,
          r2Key,
          sourceFileName: fileName,
          contentType,
          sizeBytes,
          durationSeconds,
          uploadAttemptId,
        });
        if (completion.deleted) return yield* new ClientError({ code: "THREAD_NOT_FOUND", message: "The thread was deleted." });
        if (completion.applied) return r2Key;

        const latest = yield* runQuery(internal.recordingArtifacts.getForUploadInternal, artifactKey);
        if (latest?.status === "uploaded" && latest.r2Key) return latest.r2Key;
        return yield* new ClientError({
          code: "RECORDING_UPLOAD_CONFLICT",
          message: "A newer recording upload attempt replaced this one. Try again.",
        });
      }).pipe(
        Effect.tapError((error) =>
          runMutation(internal.recordingArtifacts.markFailedInternal, {
            ...artifactKey,
            uploadAttemptId,
            error: thrownMessage(error),
          }).pipe(Effect.flatMap((failure) => failure.deleted
            ? storage.delete(r2Key).pipe(Effect.catch((cleanupError) =>
                Effect.logError("Could not delete a recording uploaded for a deleted thread", cleanupError)))
            : Effect.void))),
      );
    });

    const uploadScreenshots = Effect.fn("RecordingUploads.uploadScreenshots")(function* (
      authorId: string,
      args: { projectId: string; threadId: string; worktreePath: string },
    ) {
      const project = yield* runQuery(internal.projects.getDesktopSandboxInternal, {
        authorId,
        projectId: args.projectId,
        threadId: args.threadId,
      });
      const { sdk } = yield* sandboxes.connect({ sandboxId: project.sandboxId });
      const directory = artifactsDirectory(args.worktreePath, args.threadId);
      if (!(yield* sandboxCall(() => sdk.files.exists(directory)))) return [];
      const screenshots = selectScreenshots(yield* sandboxCall(() => sdk.files.list(directory)));

      const uploads = yield* Effect.forEach(screenshots, (screenshot) => Effect.gen(function* () {
        const bytes = yield* sandboxCall(() => sdk.files.read(`${directory}/${screenshot.fileName}`, { as: "bytes" }));
        if (bytes.byteLength > MAX_PR_SCREENSHOT_BYTES) {
          return yield* new RecordingUploadError({ message: "Screenshot exceeds the maximum upload size." });
        }
        const digest = yield* Effect.promise(() => crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
        const screenshotId = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
        yield* storeArtifact(
          { authorId, projectId: args.projectId, threadId: args.threadId, recordingId: screenshotRecordingId(screenshotId) },
          {
            r2Key: screenshotObjectKey(authorId, args.threadId, screenshotId),
            fileName: safeFileName(screenshot.fileName),
            contentType: screenshot.contentType,
            sizeBytes: bytes.byteLength,
          },
          Effect.succeed({
            blob: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: screenshot.contentType }),
            sizeBytes: bytes.byteLength,
          }),
        );
        return { fileName: screenshot.fileName, screenshotId };
      }).pipe(Effect.catch((error) =>
        Effect.logWarning(`Skipped screenshot ${screenshot.fileName}`, error).pipe(Effect.as(undefined)))));
      return uploads.filter((upload) => upload !== undefined);
    });

    return RecordingUploads.of({ uploadScreenshots });
  }));
}
