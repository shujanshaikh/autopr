"use node";

import { sandboxDefaultWorkDir, Sandboxes, type SandboxDesktop, type SandboxError } from "@autopr/agent/sandbox";
import { Context, Duration, Effect, Layer, Option, Predicate, Schedule, Schema, Stream } from "effect";
import { FetchHttpClient, HttpClient } from "effect/http";

import { internal } from "../_generated/api";
import { type ActionContext, runMutation, runQuery } from "./action";
import { ClientError, type ConvexFailure, errorMessage, thrownMessage } from "./errors";
import { type R2Error, R2Storage, safeObjectKeySegment } from "./r2";
import { syncE2BUsage } from "./projectSandbox";

const RECORDING_SOURCE_TIMEOUT = Duration.seconds(60);
const RECORDING_DASHBOARD_PORT = 33333;
const RECORDING_PREVIEW_EXPIRES_SECONDS = 5 * 60;
const RECORDING_READY_ATTEMPTS = 10;
const RECORDING_READY_POLL = Duration.seconds(1);
const MAX_RECORDING_BYTES = 250 * 1024 * 1024;
const RECORDING_CONTENT_TYPE = "video/mp4";
const E2B_RECORDING_ID = /^[A-Za-z0-9_-]{1,128}$/;

type RecordingMetadata = {
  fileName?: string;
  status?: string;
  endTime?: string;
  durationSeconds?: number;
  sizeBytes?: number;
};

const decodeFields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown));

function readMetadata(value: unknown): RecordingMetadata {
  const fields = Option.getOrElse(decodeFields(value), (): Record<string, unknown> => ({}));
  const string = (field: unknown) => Predicate.isString(field) ? field : undefined;
  const number = (field: unknown) => Predicate.isNumber(field) ? field : undefined;
  return {
    fileName: string(fields.fileName),
    status: string(fields.status),
    endTime: string(fields.endTime),
    durationSeconds: number(fields.durationSeconds),
    sizeBytes: number(fields.sizeBytes),
  };
}

export class RecordingUploadError extends Schema.TaggedError<RecordingUploadError>()("RecordingUploadError", {
  message: Schema.String,
}) {}

const tooLarge = () => new RecordingUploadError({ message: "Recording exceeds the maximum upload size." });

export type RecordingUploadFailure = ClientError | ConvexFailure | SandboxError | R2Error | RecordingUploadError;

function isPlayable(recording: RecordingMetadata) {
  return Boolean(
    (!recording.status || recording.status === "completed" || recording.status === "stopped")
      && (recording.endTime || typeof recording.durationSeconds === "number" || typeof recording.sizeBytes === "number"),
  );
}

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

function recordingDashboardVideoUrl(baseUrl: string, fileName: string) {
  const url = new URL(baseUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/videos/${encodeURIComponent(fileName)}`;
  return url.toString();
}

const pollPlayableRecording = (desktop: SandboxDesktop, recordingId: string) => {
  let latest: RecordingMetadata = {};
  const notReady = () => new RecordingUploadError({
    message: `Recording is not ready for playback yet.${latest.status ? ` Current status: ${latest.status}.` : ""}`,
  });
  return desktop.recordings.get(recordingId).pipe(
    Effect.flatMap((value) => {
      latest = readMetadata(value);
      const fileName = latest.fileName?.trim();
      return fileName && isPlayable(latest) ? Effect.succeed({ ...latest, fileName }) : Effect.fail(notReady());
    }),
    Effect.retry({ schedule: Schedule.spaced(RECORDING_READY_POLL), times: RECORDING_READY_ATTEMPTS - 1 }),
    Effect.mapError((error) => error._tag === "SandboxError" && latest.fileName ? notReady() : error),
  );
};

const collectVideo = Effect.fnUntraced(function* <E>(stream: Stream.Stream<Uint8Array, E>, declaredSize?: number) {
  if (declaredSize !== undefined && Number.isFinite(declaredSize) && declaredSize > MAX_RECORDING_BYTES) {
    return yield* tooLarge();
  }
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let sizeBytes = 0;
  yield* Stream.runForEach(stream, (chunk) => {
    sizeBytes += chunk.byteLength;
    if (sizeBytes > MAX_RECORDING_BYTES) return Effect.fail(tooLarge());
    chunks.push(new Uint8Array(chunk));
    return Effect.void;
  });
  return { blob: new Blob(chunks, { type: RECORDING_CONTENT_TYPE }), sizeBytes };
});

export class RecordingUploads extends Context.Service<RecordingUploads, {
  ensureUploaded(
    authorId: string,
    recording: { projectId: string; threadId: string; recordingId: string },
  ): Effect.Effect<{ status: "uploaded"; url: string }, RecordingUploadFailure, ActionContext>;
}>()("@autopr/backend/RecordingUploads") {
  static readonly layer: Layer.Layer<RecordingUploads, never, Sandboxes | R2Storage | HttpClient.HttpClient> =
    Layer.effect(RecordingUploads, Effect.gen(function* () {
    const sandboxes = yield* Sandboxes;
    const storage = yield* R2Storage;
    const httpClient = yield* HttpClient.HttpClient;
    const uploaded = (r2Key: string) =>
      storage.url(r2Key).pipe(Effect.map((url) => ({ status: "uploaded" as const, url })));

    const fetchDashboardVideo = (sourceUrl: string) =>
      httpClient.get(sourceUrl).pipe(
        Effect.flatMap((response) => response.status >= 200 && response.status < 300
          ? collectVideo(response.stream, Number(response.headers["content-length"]))
          : Effect.fail(new RecordingUploadError({ message: `Could not fetch Daytona recording: ${response.status}` }))),
        Effect.catchTag("HttpClientError", (error) =>
          Effect.fail(new RecordingUploadError({ message: `Could not fetch Daytona recording: ${error.reason._tag}` }))),
        Effect.timeoutOrElse({
          duration: RECORDING_SOURCE_TIMEOUT,
          orElse: () => Effect.fail(new RecordingUploadError({ message: "Timed out fetching Daytona recording." })),
        }),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      );

    const readE2BVideo = Effect.fnUntraced(function* (sandboxId: string, recordingId: string) {
      if (!E2B_RECORDING_ID.test(recordingId)) {
        return yield* new RecordingUploadError({ message: "Invalid E2B recording ID." });
      }
      const path = `${sandboxDefaultWorkDir("e2b")}/.autopr/recordings/${recordingId}.mp4`;
      const { sdk } = yield* sandboxes.connect({ provider: "e2b", sandboxId });
      const sandboxCall = <A>(evaluate: () => Promise<A>) => Effect.tryPromise({
        try: evaluate,
        catch: (cause) => new RecordingUploadError({ message: errorMessage(cause) }),
      });
      const { size } = yield* sandboxCall(() => sdk.files.stat(path));
      if (size > MAX_RECORDING_BYTES) return yield* tooLarge();
      const bytes = yield* sandboxCall(() => sdk.files.read(path, { as: "bytes" }));
      if (bytes.byteLength > MAX_RECORDING_BYTES) return yield* tooLarge();
      return { blob: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: RECORDING_CONTENT_TYPE }), sizeBytes: bytes.byteLength };
    });

    const ensureUploaded = Effect.fn("RecordingUploads.ensureUploaded")(function* (
      authorId: string,
      args: { projectId: string; threadId: string; recordingId: string },
    ) {
      const recordingKey = { authorId, ...args };
      const existing = yield* runQuery(internal.recordingArtifacts.getForUploadInternal, recordingKey);
      if (existing?.status === "uploaded" && existing.r2Key) return yield* uploaded(existing.r2Key);
      const project = yield* runMutation(internal.projects.reserveSandboxForPreviewInternal, {
        authorId,
        projectId: args.projectId,
        threadId: args.threadId,
        leaseId: "recording",
      });

      const handle = yield* sandboxes.start({ provider: project.sandboxProvider, sandboxId: project.sandboxId });
      yield* syncE2BUsage(project, true);
      if (!handle.desktop) return yield* new ClientError({ code: "SANDBOX_FEATURE_UNAVAILABLE" });
      const recording = yield* pollPlayableRecording(handle.desktop, args.recordingId);

      const readSource = project.sandboxProvider === "e2b"
        ? readE2BVideo(project.sandboxId, args.recordingId)
        : fetchDashboardVideo(yield* handle.desktop.previewUrl(RECORDING_DASHBOARD_PORT, RECORDING_PREVIEW_EXPIRES_SECONDS).pipe(
            Effect.flatMap((previewUrl) => Effect.try({
              try: () => recordingDashboardVideoUrl(previewUrl, recording.fileName),
              catch: (cause) => new RecordingUploadError({ message: errorMessage(cause) }),
            })),
          ));
      if (typeof recording.sizeBytes === "number" && recording.sizeBytes > MAX_RECORDING_BYTES) {
        return yield* tooLarge();
      }

      const r2Key = existing?.r2Key ?? recordingObjectKey(authorId, args.threadId, args.recordingId);
      const fileName = safeFileName(args.recordingId, recording.fileName);
      const uploadAttemptId = crypto.randomUUID();
      const uploadState = yield* runMutation(internal.recordingArtifacts.markUploadingInternal, {
        ...recordingKey,
        r2Key,
        sourceFileName: fileName,
        contentType: RECORDING_CONTENT_TYPE,
        sizeBytes: recording.sizeBytes,
        durationSeconds: recording.durationSeconds,
        uploadAttemptId,
      });
      if (uploadState.status === "uploaded") return yield* uploaded(uploadState.r2Key);

      return yield* Effect.gen(function* () {
        const { blob, sizeBytes } = yield* readSource;
        yield* storage.store(r2Key, blob, {
          type: RECORDING_CONTENT_TYPE,
          disposition: contentDisposition(fileName),
          cacheControl: "private, max-age=3600",
        }).pipe(Effect.catchTag("R2ObjectExists", () => Effect.void));

        const completion = yield* runMutation(internal.recordingArtifacts.markUploadedInternal, {
          ...recordingKey,
          r2Key,
          sourceFileName: fileName,
          contentType: RECORDING_CONTENT_TYPE,
          sizeBytes,
          durationSeconds: recording.durationSeconds,
          uploadAttemptId,
        });
        if (completion.deleted) return yield* new ClientError({ code: "THREAD_NOT_FOUND", message: "The thread was deleted." });
        if (completion.applied) return yield* uploaded(r2Key);

        const latest = yield* runQuery(internal.recordingArtifacts.getForUploadInternal, recordingKey);
        if (latest?.status === "uploaded" && latest.r2Key) return yield* uploaded(latest.r2Key);
        return yield* new ClientError({
          code: "RECORDING_UPLOAD_CONFLICT",
          message: "A newer recording upload attempt replaced this one. Try again.",
        });
      }).pipe(
        Effect.tapError((error) =>
          runMutation(internal.recordingArtifacts.markFailedInternal, {
            ...recordingKey,
            uploadAttemptId,
            error: thrownMessage(error),
          }).pipe(Effect.flatMap((failure) => failure.deleted
            ? storage.delete(r2Key).pipe(Effect.catch((cleanupError) =>
                Effect.logError("Could not delete a recording uploaded for a deleted thread", cleanupError)))
            : Effect.void))),
      );
    });

    return RecordingUploads.of({ ensureUploaded });
  }));
}
