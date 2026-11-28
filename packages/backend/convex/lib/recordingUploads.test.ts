import { SandboxError, SandboxProviderFailure, type SandboxDesktop } from "@autopr/agent/sandbox";
import { assert, describe, expect, it } from "@effect/vitest";
import { Effect, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { vi } from "vite-plus/test";

import { actionContext, fakeActionCtx, fakeHandle, fakeHttpClient, fakeSandboxes, mutationNames } from "./effect.test-helper";
import { ClientError } from "./errors";
import { R2Storage } from "./r2";
import { RecordingUploads } from "./recordingUploads";

const recorderBusy = new SandboxError({
  provider: "daytona",
  reason: new SandboxProviderFailure({ message: "recorder busy" }),
});

function setup(options: {
  readings: ReadonlyArray<unknown>;
  mutation?: (name: string) => unknown;
  video?: Uint8Array;
}) {
  const get = vi.fn();
  const read = Effect.suspend(() => {
    const reading = options.readings[Math.min(get.mock.calls.length, options.readings.length - 1)];
    get();
    return reading instanceof SandboxError ? Effect.fail(reading) : Effect.succeed(reading);
  });
  const desktop = {
    recordings: { get: () => read },
    previewUrl: () => Effect.succeed("https://33333-sandbox.proxy.test/token"),
  } as unknown as SandboxDesktop;
  const ctx = fakeActionCtx((name) => {
    if (name === "projects:reserveSandboxForPreviewInternal") return { sandboxId: "sandbox-1", sandboxProvider: "daytona" };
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
  const fetched: URL[] = [];
  const http = fakeHttpClient((url) => {
    fetched.push(url);
    return new Response(new Blob([new Uint8Array(options.video ?? [1, 2, 3])]));
  });
  const layer = RecordingUploads.layer.pipe(
    Layer.provide(Layer.mergeAll(fakeSandboxes({ handle: fakeHandle({ desktop }) }).layer, storage, http)),
    Layer.provideMerge(actionContext(ctx)),
  );
  const upload = RecordingUploads.use((uploads) =>
    uploads.ensureUploaded("author-1", { projectId: "project-1", threadId: "thread-1", recordingId: "recording-1" }))
    .pipe(Effect.provide(layer));
  return { ctx, get, upload, stored, deleted, fetched };
}

const advancePolls = (polls: number) => Effect.gen(function* () {
  for (let poll = 0; poll < polls; poll += 1) {
    yield* Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    yield* TestClock.adjust("1 second");
  }
});

describe("recording upload", () => {
  it.effect("keeps polling the recorder through a failed read until the file is playable", () => Effect.gen(function* () {
    const { ctx, get, upload } = setup({
      readings: [recorderBusy, { fileName: "demo.mp4", status: "recording" }, { fileName: "demo.mp4", status: "completed", sizeBytes: 1_024 }],
      mutation: (name) => name.endsWith("markUploadingInternal") ? { status: "uploaded", r2Key: "recordings/demo.mp4" } : null,
    });

    const fiber = yield* Effect.forkChild(upload);
    yield* advancePolls(3);
    expect(yield* Fiber.join(fiber)).toEqual({ status: "uploaded", url: "https://r2.test/recordings/demo.mp4" });
    expect(get).toHaveBeenCalledTimes(3);
    expect(mutationNames(ctx)[0]).toBe("projects:reserveSandboxForPreviewInternal");
    expect(ctx.runMutation.mock.calls[1]![1]).toMatchObject({ sizeBytes: 1_024, sourceFileName: "demo.mp4" });
  }));

  it.effect("reports the recorder's last status, not a later read error, once polling gives up", () => Effect.gen(function* () {
    const { get, upload } = setup({ readings: [{ fileName: "demo.mp4", status: "recording" }, recorderBusy] });

    const fiber = yield* Effect.forkChild(Effect.flip(upload));
    yield* advancePolls(10);
    const error = yield* Fiber.join(fiber);
    expect(error.message).toBe("Recording is not ready for playback yet. Current status: recording.");
    expect(get).toHaveBeenCalledTimes(10);
  }));

  it.effect("fetches Daytona's video, and removes it when the thread was deleted meanwhile", () => Effect.gen(function* () {
    const { ctx, upload, stored, deleted, fetched } = setup({
      readings: [{ fileName: "demo video.mp4", status: "completed", durationSeconds: 3 }],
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
    expect(fetched[0]!.href).toBe("https://33333-sandbox.proxy.test/token/videos/demo%20video.mp4");
    expect(stored).toEqual(["recordings/author-1/thread-1/recording-1.mp4"]);
    expect(deleted).toEqual(stored);
    expect(mutationNames(ctx)).toEqual([
      "projects:reserveSandboxForPreviewInternal",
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
      if (name === "projects:getDesktopSandboxInternal") return { sandboxId: "sandbox-1", sandboxProvider: "daytona" };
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
    const directory = "/home/daytona/worktrees/widget/thread-1/.autopr/artifacts/thread-1";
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
      Layer.provide(Layer.mergeAll(fakeSandboxes({ sdk }).layer, storage, fakeHttpClient(() => new Response(null, { status: 500 })))),
      Layer.provideMerge(actionContext(ctx)),
    );

    const uploads = yield* RecordingUploads.use((recordings) => recordings.uploadScreenshots("author-1", {
      projectId: "project-1",
      threadId: "thread-1",
      worktreePath: "/home/daytona/worktrees/widget/thread-1",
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
      name === "projects:getDesktopSandboxInternal" ? { sandboxId: "sandbox-1", sandboxProvider: "e2b" } : null);
    const sdk = { files: { exists: async () => false } } as never;
    const storage = Layer.succeed(R2Storage, R2Storage.of({
      url: () => Effect.die("unused"),
      store: () => Effect.die("unused"),
      delete: () => Effect.die("unused"),
    }));
    const layer = RecordingUploads.layer.pipe(
      Layer.provide(Layer.mergeAll(fakeSandboxes({ sdk }).layer, storage, fakeHttpClient(() => new Response(null, { status: 500 })))),
      Layer.provideMerge(actionContext(ctx)),
    );
    const uploads = yield* RecordingUploads.use((recordings) =>
      recordings.uploadScreenshots("author-1", { projectId: "project-1", threadId: "thread-1", worktreePath: "/workspace/widget" }))
      .pipe(Effect.provide(layer));
    expect(uploads).toEqual([]);
    expect(ctx.runMutation).not.toHaveBeenCalled();
  }));
});
