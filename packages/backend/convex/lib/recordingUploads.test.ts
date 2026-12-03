import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { vi } from "vite-plus/test";

import { actionContext, fakeActionCtx, fakeSandboxes } from "./effect.test-helper";
import { R2Storage } from "./r2";
import { RecordingUploads } from "./recordingUploads";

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
