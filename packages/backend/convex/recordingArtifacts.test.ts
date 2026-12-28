import { describe, expect, it } from "vite-plus/test";

import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { getScreenshotKeyInternal } from "./recordingArtifacts";

const uploaded = "a".repeat(64);
const uploading = "b".repeat(64);

describe("getScreenshotKeyInternal", () => {
  it("resolves only finished screenshot uploads on the same thread", async () => {
    const { db } = fakeDb({
      threads: [{ authorId: "author-1", threadId: "thread-1" }, { authorId: "author-1", threadId: "thread-2" }],
      recordingArtifacts: [
        { authorId: "author-1", threadId: "thread-1", recordingId: `screenshot-${uploaded}`, r2Key: "screenshots/a", status: "uploaded" },
        { authorId: "author-1", threadId: "thread-1", recordingId: `screenshot-${uploading}`, r2Key: "screenshots/b", status: "uploading" },
        { authorId: "author-1", threadId: "thread-1", recordingId: uploaded, r2Key: "recordings/a.mp4", status: "uploaded" },
        { authorId: "author-1", threadId: "deleted", recordingId: `screenshot-${uploaded}`, r2Key: "screenshots/a", status: "uploaded" },
      ],
    });
    const lookup = (threadId: string, screenshotId: string) =>
      handlerOf(getScreenshotKeyInternal)({ db } as never, { threadId, screenshotId });

    expect(await lookup("thread-1", uploaded)).toBe("screenshots/a");
    expect(await lookup("thread-1", uploading)).toBeNull();
    expect(await lookup("thread-2", uploaded)).toBeNull();
    expect(await lookup("deleted", uploaded)).toBeNull();
  });
});
