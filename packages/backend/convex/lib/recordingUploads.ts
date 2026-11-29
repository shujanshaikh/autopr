"use node";

import {
  getRecording,
  recordingVideoPath,
  SANDBOX_HOME,
  Sandboxes,
  type SandboxError,
  type SandboxSession,
} from "@autopr/agent/sandbox";
import { Context, Duration, Effect, Layer, Option, Schedule, Schema } from "effect";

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

const RECORDING_READY_ATTEMPTS = 10;
const RECORDING_READY_POLL = Duration.seconds(1);
const MAX_RECORDING_BYTES = 250 * 1024 * 1024;
const RECORDING_CONTENT_TYPE = "video/mp4";

type ArtifactKey = { authorId: string; projectId: string; threadId: string; recordingId: string };

export class RecordingUploadError extends Schema.TaggedError<RecordingUploadError>()("RecordingUploadError", {
  message: Schema.String,
}) {}

const sandboxCall = <A>(evaluate: () => Promise<A>) => Effect.tryPromise({
  try: evaluate,
  catch: (cause) => new RecordingUploadError({ message: errorMessage(cause) }),
});

const tooLarge = () => new RecordingUploadError({ message: "Recording exceeds the maximum upload size." });

export type RecordingUploadFailure = ClientError | ConvexFailure | SandboxError | R2Error | RecordingUploadError;

function safeFileName(recordingId: string, fileName?: string) {
  const candidate = fileName?.trim() || `${recordingId}.mp4`;
  return candidate.replace(/[^a-zA-Z0-9._ -]/g, "_").slice(0, 180) || `${recordingId}.mp4`;
}

function contentDisposition(fileName: string) {
  const fallback = fileName.replace(/["\\\r\n]/g, "_");
  return `inline; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

function recordingObjectKey(authorId: string, threadId: string, recordingId: string) {
  return [
    "recordings",
    safeObjectKeySegment(authorId),
    safeObjectKeySegment(threadId),
    `${safeObjectKeySegment(recordingId)}.mp4`,
  ].join("/");
}

function screenshotObjectKey(authorId: string, threadId: string, screenshotId: string) {
  return ["screenshots", safeObjectKeySegment(authorId), safeObjectKeySegment(threadId), screenshotId].join("/");
}

const completedRecording = (session: SandboxSession, recordingId: string) =>
  getRecording(session, recordingId).pipe(
    Effect.flatMap((recording) => recording.status === "completed"
      ? Effect.succeed(recording)
      : Effect.fail(new RecordingUploadError({ message: "Recording is not ready for playback yet." }))),
    Effect.retry({ schedule: Schedule.spaced(RECORDING_READY_POLL), times: RECORDING_READY_ATTEMPTS - 1 }),
  );

const readVideo = Effect.fnUntraced(function* (session: SandboxSession, recordingId: string) {
  const path = yield* Option.match(recordingVideoPath(recordingId), {
    onNone: () => Effect.fail(new RecordingUploadError({ message: "Invalid recording ID." })),
    onSome: Effect.succeed,
  });
  const { size } = yield* sandboxCall(() => session.sdk.files.stat(path));
  if (size > MAX_RECORDING_BYTES) return yield* tooLarge();
  const bytes = yield* sandboxCall(() => session.sdk.files.read(path, { as: "bytes" }));
  if (bytes.byteLength > MAX_RECORDING_BYTES) return yield* tooLarge();
  return { blob: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: RECORDING_CONTENT_TYPE }), sizeBytes: bytes.byteLength };
});

export class RecordingUploads extends Context.Service<RecordingUploads, {
  ensureUploaded(
    authorId: string,
    recording: { projectId: string; threadId: string; recordingId: string },
  ): Effect.Effect<{ status: "uploaded"; url: string }, RecordingUploadFailure, ActionContext>;
  uploadScreenshots(
    authorId: string,
    workspace: { projectId: string; threadId: string; worktreePath: string },
  ): Effect.Effect<ReadonlyArray<{ fileName: string; screenshotId: string }>, RecordingUploadFailure, ActionContext>;
}>()("@autopr/backend/RecordingUploads") {
  static readonly layer: Layer.Layer<RecordingUploads, never, Sandboxes | R2Storage> =
    Layer.effect(RecordingUploads, Effect.gen(function* () {
    const sandboxes = yield* Sandboxes;
    const storage = yield* R2Storage;
    const uploaded = (r2Key: string) =>
      storage.url(r2Key).pipe(Effect.map((url) => ({ status: "uploaded" as const, url })));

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

    const ensureUploaded = Effect.fn("RecordingUploads.ensureUploaded")(function* (
      authorId: string,
      args: { projectId: string; threadId: string; recordingId: string },
    ) {
      const recordingKey = { authorId, ...args };
      const existing = yield* runQuery(internal.recordingArtifacts.getForUploadInternal, recordingKey);
      if (existing?.status === "uploaded" && existing.r2Key) return yield* uploaded(existing.r2Key);
      const project = yield* runMutation(internal.projects.touchSandboxForPreviewInternal, {
        authorId,
        projectId: args.projectId,
        threadId: args.threadId,
      });

      const { sandbox, sdk } = yield* sandboxes.connect({ sandboxId: project.sandboxId });
      const session: SandboxSession = { sandbox, sdk, workDir: SANDBOX_HOME };
      const recording = yield* completedRecording(session, args.recordingId);
      if (typeof recording.sizeBytes === "number" && recording.sizeBytes > MAX_RECORDING_BYTES) {
        return yield* tooLarge();
      }

      const r2Key = existing?.r2Key ?? recordingObjectKey(authorId, args.threadId, args.recordingId);
      return yield* uploaded(yield* storeArtifact(recordingKey, {
        r2Key,
        fileName: safeFileName(args.recordingId, recording.fileName),
        contentType: RECORDING_CONTENT_TYPE,
        sizeBytes: recording.sizeBytes,
        durationSeconds: recording.durationSeconds,
      }, readVideo(session, args.recordingId)));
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
            fileName: safeFileName(screenshotId, screenshot.fileName),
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

    return RecordingUploads.of({ ensureUploaded, uploadScreenshots });
  }));
}
