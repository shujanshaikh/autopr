"use node";

import { connectE2BSandbox, daytonaClient } from "@autopr/agent/sandbox";
import { isRecord } from "@autopr/shared/is-record";
import { ConvexError, v } from "convex/values";
import { sleep } from "./lib/sleep";

import { internal } from "./_generated/api";
import { action } from "./_generated/server";
import { requireUserId } from "./lib/auth";
import { errorMessage } from "./lib/errors";
import {
  isExistingR2ObjectError,
  r2,
  r2ActionCtx,
  safeObjectKeySegment,
  SIGNED_URL_TTL_SECONDS,
} from "./lib/r2";

type EnsureUploadedResult = {
  status: "uploaded";
  url: string;
};

const RECORDING_SOURCE_FETCH_TIMEOUT_MS = 60_000;
const RECORDING_DASHBOARD_PORT = 33333;
const RECORDING_PREVIEW_EXPIRES_SECONDS = 5 * 60;
const RECORDING_READY_ATTEMPTS = 10;
const RECORDING_READY_RETRY_MS = 1_000;
const MAX_RECORDING_BYTES = 250 * 1024 * 1024;

type DaytonaRecording = {
  fileName?: string;
  status?: string;
  endTime?: string;
  durationSeconds?: number;
  sizeBytes?: number;
};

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

function normalizeRecording(value: unknown): DaytonaRecording {
  if (!isRecord(value)) return {};

  return {
    fileName: typeof value.fileName === "string" ? value.fileName : undefined,
    status: typeof value.status === "string" ? value.status : undefined,
    endTime: typeof value.endTime === "string" ? value.endTime : undefined,
    durationSeconds: typeof value.durationSeconds === "number" ? value.durationSeconds : undefined,
    sizeBytes: typeof value.sizeBytes === "number" ? value.sizeBytes : undefined,
  };
}

function isPlayableRecording(recording: DaytonaRecording) {
  return Boolean(
    (!recording.status || recording.status === "completed" || recording.status === "stopped")
      && (recording.endTime || typeof recording.durationSeconds === "number" || typeof recording.sizeBytes === "number"),
  );
}

/** Polls a provider's recording metadata until the recorder has finished the file. */
async function pollPlayableRecording(read: () => Promise<unknown>) {
  let latest: DaytonaRecording = {};
  let lastError: unknown;

  for (let attempt = 1; attempt <= RECORDING_READY_ATTEMPTS; attempt += 1) {
    try {
      latest = normalizeRecording(await read());
      const fileName = latest.fileName?.trim();
      if (fileName && isPlayableRecording(latest)) return { ...latest, fileName };
    } catch (error) {
      lastError = error;
    }

    if (attempt < RECORDING_READY_ATTEMPTS) await sleep(RECORDING_READY_RETRY_MS);
  }

  if (lastError && !latest.fileName) throw lastError;
  throw new Error(`Recording is not ready for playback yet.${latest.status ? ` Current status: ${latest.status}.` : ""}`);
}

function recordingDashboardVideoUrl(baseUrl: string, fileName: string) {
  const url = new URL(baseUrl);
  const basePath = url.pathname.replace(/\/+$/, "");
  url.pathname = `${basePath}/videos/${encodeURIComponent(fileName)}`;
  return url.toString();
}

async function readLimitedStream(stream: ReadableStream<Uint8Array>, declaredSize?: number) {
  if (declaredSize !== undefined && Number.isFinite(declaredSize) && declaredSize > MAX_RECORDING_BYTES) {
    throw new Error("Recording exceeds the maximum upload size.");
  }

  const reader = stream.getReader();
  const chunks: ArrayBuffer[] = [];
  let sizeBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      sizeBytes += value.byteLength;
      if (sizeBytes > MAX_RECORDING_BYTES) {
        await reader.cancel("Recording exceeds the maximum upload size.");
        throw new Error("Recording exceeds the maximum upload size.");
      }
      const chunk = new Uint8Array(value.byteLength);
      chunk.set(value);
      chunks.push(chunk.buffer);
    }
  } finally {
    reader.releaseLock();
  }

  return { blob: new Blob(chunks, { type: "video/mp4" }), sizeBytes };
}

async function readLimitedBlob(response: Response) {
  const declaredSize = Number(response.headers.get("content-length"));
  if (!response.body) throw new Error("Daytona recording response did not include a body.");
  return await readLimitedStream(response.body, declaredSize);
}

async function fetchRecordingSource(sourceUrl: string) {
  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort();
  }, RECORDING_SOURCE_FETCH_TIMEOUT_MS);

  try {
    const response = await fetch(sourceUrl, {
      redirect: "error",
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(`Could not fetch Daytona recording: ${response.status} ${response.statusText}`);
    }

    return await readLimitedBlob(response);
  } catch (error) {
    if (error instanceof Error && error.name === "AbortError") {
      throw new Error("Timed out fetching Daytona recording.");
    }

    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export const ensureUploaded = action({
  args: {
    projectId: v.string(),
    threadId: v.string(),
    recordingId: v.string(),
  },
  returns: v.object({
    status: v.literal("uploaded"),
    url: v.string(),
  }),
  handler: async (ctx, args): Promise<EnsureUploadedResult> => {
    const authorId = await requireUserId(ctx);
    const [existing, project] = await Promise.all([
      ctx.runQuery(internal.recordingArtifacts.getForUploadInternal, {
        authorId,
        projectId: args.projectId,
        threadId: args.threadId,
        recordingId: args.recordingId,
      }),
      ctx.runQuery(internal.projects.getDesktopSandboxInternal, {
        authorId,
        projectId: args.projectId,
      }),
    ]);

    if (existing?.status === "uploaded" && existing.r2Key) {
      return {
        status: "uploaded",
        url: await r2.getUrl(existing.r2Key, { expiresIn: SIGNED_URL_TTL_SECONDS }),
      };
    }

    let recording: Awaited<ReturnType<typeof pollPlayableRecording>>;
    let readSource: () => Promise<{ blob: Blob; sizeBytes: number }>;
    if (project.sandboxProvider === "e2b") {
      // Connecting resumes a paused sandbox, so its usage is re-synced.
      const sandbox = await connectE2BSandbox(project.sandboxId);
      await ctx.runMutation(internal.sandboxCosts.requestE2BUsageSyncInternal, {
        sandboxId: project.sandboxId,
        running: true,
      });
      recording = await pollPlayableRecording(() => sandbox.computerUse.recording.get(args.recordingId));
      readSource = async () => {
        const { stream, size } = await sandbox.readRecordingVideo(args.recordingId, {
          maxBytes: MAX_RECORDING_BYTES,
          idleTimeoutMs: RECORDING_SOURCE_FETCH_TIMEOUT_MS,
        });
        return await readLimitedStream(stream, size);
      };
    } else {
      const sandbox = await daytonaClient().get(project.sandboxId);
      recording = await pollPlayableRecording(() => sandbox.computerUse.recording.get(args.recordingId));
      const preview = await sandbox.getSignedPreviewUrl(
        RECORDING_DASHBOARD_PORT,
        RECORDING_PREVIEW_EXPIRES_SECONDS,
      );
      const sourceUrl = recordingDashboardVideoUrl(preview.url, recording.fileName);
      readSource = () => fetchRecordingSource(sourceUrl);
    }
    if (typeof recording.sizeBytes === "number" && recording.sizeBytes > MAX_RECORDING_BYTES) {
      throw new Error("Recording exceeds the maximum upload size.");
    }
    const r2Key = existing?.r2Key ?? recordingObjectKey(authorId, args.threadId, args.recordingId);
    const fileName = safeFileName(args.recordingId, recording.fileName);
    const contentType = "video/mp4";
    const uploadAttemptId = crypto.randomUUID();
    const uploadState = await ctx.runMutation(internal.recordingArtifacts.markUploadingInternal, {
      authorId,
      projectId: args.projectId,
      threadId: args.threadId,
      recordingId: args.recordingId,
      r2Key,
      sourceFileName: fileName,
      contentType,
      sizeBytes: recording.sizeBytes,
      durationSeconds: recording.durationSeconds,
      uploadAttemptId,
    });

    if (uploadState.status === "uploaded") {
      return {
        status: "uploaded",
        url: await r2.getUrl(uploadState.r2Key, { expiresIn: SIGNED_URL_TTL_SECONDS }),
      };
    }

    try {
      const { blob, sizeBytes } = await readSource();

      try {
        await r2.store(r2ActionCtx(ctx), blob, {
          key: r2Key,
          type: contentType,
          disposition: contentDisposition(fileName),
          cacheControl: "private, max-age=3600",
        });
      } catch (error) {
        if (!isExistingR2ObjectError(error, r2Key)) {
          throw error;
        }
      }

      const completion = await ctx.runMutation(internal.recordingArtifacts.markUploadedInternal, {
        authorId,
        projectId: args.projectId,
        threadId: args.threadId,
        recordingId: args.recordingId,
        r2Key,
        sourceFileName: fileName,
        contentType,
        sizeBytes,
        durationSeconds: recording.durationSeconds,
        uploadAttemptId,
      });

      if (completion.deleted) {
        // The failure path below removes the object.
        throw new ConvexError({ code: "THREAD_NOT_FOUND", message: "The thread was deleted." });
      }
      if (!completion.applied) {
        const latest = await ctx.runQuery(internal.recordingArtifacts.getForUploadInternal, {
          authorId,
          projectId: args.projectId,
          threadId: args.threadId,
          recordingId: args.recordingId,
        });
        if (latest?.status === "uploaded" && latest.r2Key) {
          return {
            status: "uploaded",
            url: await r2.getUrl(latest.r2Key, { expiresIn: SIGNED_URL_TTL_SECONDS }),
          };
        }

        throw new ConvexError({
          code: "RECORDING_UPLOAD_CONFLICT",
          message: "A newer recording upload attempt replaced this one. Try again.",
        });
      }

      return {
        status: "uploaded",
        url: await r2.getUrl(r2Key, { expiresIn: SIGNED_URL_TTL_SECONDS }),
      };
    } catch (error) {
      const failure = await ctx.runMutation(internal.recordingArtifacts.markFailedInternal, {
        authorId,
        projectId: args.projectId,
        threadId: args.threadId,
        recordingId: args.recordingId,
        uploadAttemptId,
        error: errorMessage(error),
      });

      if (failure.deleted) {
        await r2.deleteObject(r2ActionCtx(ctx), r2Key).catch((cleanupError: unknown) => {
          console.error("Could not delete a recording uploaded for a deleted thread", cleanupError);
        });
      }
      throw error;
    }
  },
});
