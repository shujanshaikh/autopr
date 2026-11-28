import { describe, expect, it, assert } from "@effect/vitest";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { vi } from "vite-plus/test";

import { actionContext, fakeActionCtx, fakeSandboxes, mutationNames } from "./effect.test-helper";
import { ClientError } from "./errors";
import { R2Storage } from "./r2";
import { RecordingUploads } from "./recordingUploads";

const VIDEO = "/home/user/.autopr/recordings/recording-1.mp4";

const recording = (status: string, fields: Record<string, unknown> = {}) => JSON.stringify({
  id: "recording-1",
  fileName: "recording-1.mp4",
  filePath: VIDEO,
  status,
  ...fields,
});

function setup(options: {
  readings: ReadonlyArray<string | Error>;
  mutation?: (name: string) => unknown;
  video?: Uint8Array;
}) {
  const get = vi.fn();
  const read = vi.fn(async (path: string) => {
    if (path === VIDEO) return options.video ?? new Uint8Array([1, 2, 3]);
    const reading = options.readings[Math.min(get.mock.calls.length, options.readings.length - 1)]!;
    get();
    if (reading instanceof Error) throw reading;
    return reading;
  });
  const sdk = { files: { read, stat: async () => ({ size: (options.video ?? [1, 2, 3]).length }) } } as never;
  const ctx = fakeActionCtx((name) => {
    if (name === "projects:touchSandboxForPreviewInternal") return { sandboxId: "sandbox-1" };
    if (name === "recordingArtifacts:getForUploadInternal") return null;
    return options.mutation?.(name) ?? null;
  });
  const stored: string[] = [];
  const deleted: string[] = [];
  const storage = Layer.succeed(R2Storage, R2Storage.of({
    url: (key) => Effect.succeed(`https://r2.test/${key}`),
    store: (key) => Effect.sync(() => { stored.push(key); }),
    delete: (key) => Effect.sync(() => { deleted.push(key); }),
  }));
  const layer = RecordingUploads.layer.pipe(
    Layer.provide(Layer.mergeAll(fakeSandboxes({ sdk }).layer, storage)),
    Layer.provideMerge(actionContext(ctx)),
  );
  const upload = RecordingUploads.use((uploads) =>
    uploads.ensureUploaded("author-1", { projectId: "project-1", threadId: "thread-1", recordingId: "recording-1" }))
    .pipe(Effect.provide(layer));
  return { ctx, get, read, upload, stored, deleted };
}

const advancePolls = (polls: number) => Effect.gen(function* () {
  for (let poll = 0; poll < polls; poll += 1) {
    yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    yield* TestClock.adjust("1 second");
  }
});

describe("recording upload", () => {
  it.effect("keeps polling the recording through a failed read until it completes", () => Effect.gen(function* () {
    const { ctx, get, upload } = setup({
      readings: [new Error("busy"), recording("recording"), recording("completed", { sizeBytes: 1_024 })],
      mutation: (name) => name.endsWith("markUploadingInternal") ? { status: "uploaded", r2Key: "recordings/demo.mp4" } : null,
    });

    const fiber = yield* Effect.forkChild(upload);
    yield* advancePolls(3);
    expect(yield* Fiber.join(fiber)).toEqual({ status: "uploaded", url: "https://r2.test/recordings/demo.mp4" });
    expect(get).toHaveBeenCalledTimes(3);
    expect(mutationNames(ctx)[0]).toBe("projects:touchSandboxForPreviewInternal");
    expect(ctx.runMutation.mock.calls[1]![1]).toMatchObject({ sizeBytes: 1_024, sourceFileName: "recording-1.mp4" });
  }));

  it.effect("gives up when the recording never completes", () => Effect.gen(function* () {
    const { get, upload } = setup({ readings: [recording("recording")] });

    const fiber = yield* Effect.forkChild(Effect.flip(upload));
    yield* advancePolls(10);
    const error = yield* Fiber.join(fiber);
    expect(error.message).toBe("Recording is not ready for playback yet.");
    expect(get).toHaveBeenCalledTimes(10);
  }));

  it.effect("reads the video off the sandbox, and removes it when the thread was deleted meanwhile", () => Effect.gen(function* () {
    const { ctx, read, upload, stored, deleted } = setup({
      readings: [recording("completed", { durationSeconds: 3 })],
      mutation: (name) => {
        if (name.endsWith("markUploadingInternal")) return { status: "uploading" };
        if (name.endsWith("markUploadedInternal")) return { applied: false, deleted: true };
        if (name.endsWith("markFailedInternal")) return { deleted: true };
        return null;
      },
    });

    const error = yield* Effect.flip(upload);
    assert.instanceOf(error, ClientError);
    expect(error.code).toBe("THREAD_NOT_FOUND");
    expect(read).toHaveBeenCalledWith(VIDEO, { as: "bytes" });
    expect(stored).toEqual(["recordings/author-1/thread-1/recording-1.mp4"]);
    expect(deleted).toEqual(stored);
    expect(mutationNames(ctx)).toEqual([
      "projects:touchSandboxForPreviewInternal",
      "recordingArtifacts:markUploadingInternal",
      "recordingArtifacts:markUploadedInternal",
      "recordingArtifacts:markFailedInternal",
    ]);
    expect(ctx.runMutation.mock.calls[2]![1]).toMatchObject({ sizeBytes: 3 });
  }));
});

describe("screenshot upload", () => {
  it.effect("stores the workspace's screenshots under content-addressed keys and skips unreadable ones", () => Effect.gen(function* () {
    const ctx = fakeActionCtx((name) => {
      if (name === "projects:getDesktopSandboxInternal") return { sandboxId: "sandbox-1" };
      if (name.endsWith("markUploadingInternal")) return { status: "uploading" };
      if (name.endsWith("markUploadedInternal")) return { applied: true };
      if (name.endsWith("markFailedInternal")) return { deleted: false };
      return null;
    });
    const stored: Array<{ key: string; type: string }> = [];
    const storage = Layer.succeed(R2Storage, R2Storage.of({
      url: (key) => Effect.succeed(`https://r2.test/${key}`),
      store: (key, _body, options) => Effect.sync(() => { stored.push({ key, type: options.type }); }),
      delete: () => Effect.void,
    }));
    const directory = "/home/user/widget/.autopr/artifacts/thread-1";
    const read = vi.fn(async (path: string) => {
      if (path.endsWith("broken.png")) throw new Error("gone");
      return new Uint8Array([1, 2, 3]);
    });
    const sdk = {
      files: {
        exists: async (path: string) => path === directory,
        list: async () => [
          { path: `${directory}/after.png`, type: "file", size: 3, modifiedAt: 2 },
          { path: `${directory}/broken.png`, type: "file", size: 3, modifiedAt: 1 },
          { path: `${directory}/notes.txt`, type: "file", size: 3, modifiedAt: 1 },
        ],
        read,
      },
    } as never;
    const layer = RecordingUploads.layer.pipe(
      Layer.provide(Layer.mergeAll(fakeSandboxes({ sdk }).layer, storage)),
      Layer.provideMerge(actionContext(ctx)),
    );

    const uploads = yield* RecordingUploads.use((recordings) => recordings.uploadScreenshots("author-1", {
      projectId: "project-1",
      threadId: "thread-1",
      worktreePath: "/home/user/widget",
    })).pipe(Effect.provide(layer));

    const sha = "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81";
    expect(uploads).toEqual([{ fileName: "after.png", screenshotId: sha }]);
    expect(stored).toEqual([{ key: `screenshots/author-1/thread-1/${sha}`, type: "image/png" }]);
    expect(read.mock.calls.map(([path]) => path)).toEqual([`${directory}/broken.png`, `${directory}/after.png`]);
    expect(ctx.runMutation.mock.calls[0]![1]).toMatchObject({ recordingId: `screenshot-${sha}`, contentType: "image/png", sizeBytes: 3 });
    expect(ctx.runQuery.mock.calls[0]![1]).toEqual({ authorId: "author-1", projectId: "project-1", threadId: "thread-1" });
  }));

  it.effect("uploads nothing when the workspace has no artifacts directory", () => Effect.gen(function* () {
    const ctx = fakeActionCtx((name) =>
      name === "projects:getDesktopSandboxInternal" ? { sandboxId: "sandbox-1" } : null);
    const sdk = { files: { exists: async () => false } } as never;
    const storage = Layer.succeed(R2Storage, R2Storage.of({
      url: () => Effect.die("unused"),
      store: () => Effect.die("unused"),
      delete: () => Effect.die("unused"),
    }));
    const layer = RecordingUploads.layer.pipe(
      Layer.provide(Layer.mergeAll(fakeSandboxes({ sdk }).layer, storage)),
      Layer.provideMerge(actionContext(ctx)),
    );
    const uploads = yield* RecordingUploads.use((recordings) =>
      recordings.uploadScreenshots("author-1", { projectId: "project-1", threadId: "thread-1", worktreePath: "/workspace/widget" }))
      .pipe(Effect.provide(layer));
    expect(uploads).toEqual([]);
    expect(ctx.runMutation).not.toHaveBeenCalled();
  }));
});
