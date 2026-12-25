import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { getUrl, getUrls } from "./imageUploads";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { r2, SIGNED_URL_TTL_SECONDS, signedR2Url } from "./lib/r2";
import { listLatestTurn } from "./messages";
import { url as wallpaperUrl } from "./wallpapers";

const MINUTE = 60_000;
const windowStart = Date.UTC(2026, 0, 1, 10, 30);

const { db } = fakeDb({
  projects: [{ projectId: "p", authorId: "owner" }],
  threads: [{ threadId: "t", projectId: "p", authorId: "owner" }],
  uploadedImages: [{ key: "mine", authorId: "owner" }, { key: "theirs", authorId: "someone-else" }],
  messages: [{
    threadId: "t",
    projectId: "p",
    authorId: "owner",
    messageId: "u",
    role: "user",
    createdAt: 1,
    updatedAt: 1,
    parts: ["mine", "theirs"].map((r2Key) => ({
      type: "file",
      mediaType: "image/png",
      url: "https://stored.test/",
      providerMetadata: { autopr: { r2Key } },
    })),
  }],
});
const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } } as never;

const originalConfig = { ...r2.config };

async function linksAt(time: number) {
  vi.setSystemTime(time);
  const [message] = await handlerOf(listLatestTurn)(ctx, { threadId: "t" }) as Array<{ parts: Array<{ url: string }> }>;
  return {
    upload: await handlerOf(getUrl)(ctx, { key: "mine" }) as string,
    wallpaper: await handlerOf(wallpaperUrl)(ctx, { key: "mine" }) as string,
    message: message!.parts[0]!.url,
    othersInMessage: message!.parts[1]!.url,
  };
}

function expiresAt(link: string) {
  const params = new URL(link).searchParams;
  const signedAt = params.get("X-Amz-Date")!.replace(/^(....)(..)(..)T(..)(..)(..)Z$/, "$1-$2-$3T$4:$5:$6Z");
  return Date.parse(signedAt) + Number(params.get("X-Amz-Expires")) * 1000;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  Object.assign(r2.config, { bucket: "files", endpoint: "https://r2.test", accessKeyId: "id", secretAccessKey: "secret" });
});

afterEach(() => {
  vi.useRealTimers();
  Object.assign(r2.config, originalConfig);
});

describe("links to uploaded files", () => {
  it("are the same everywhere for a whole window and change in the next one", async () => {
    const first = await linksAt(windowStart);
    expect(first.wallpaper).toBe(first.upload);
    expect(first.message).toBe(first.upload);
    expect(await linksAt(windowStart + 12 * MINUTE)).toEqual(first);
    expect(await linksAt(windowStart + 30 * MINUTE - 1)).toEqual(first);
    expect((await linksAt(windowStart + 30 * MINUTE)).upload).not.toBe(first.upload);
  });

  it("always have between 60 and 90 minutes left", async () => {
    for (let offset = 0; offset <= 60 * MINUTE; offset += MINUTE / 4) {
      const now = windowStart + offset;
      const left = expiresAt((await linksAt(now)).upload) - now;
      expect(left).toBeGreaterThanOrEqual(60 * MINUTE);
      expect(left).toBeLessThanOrEqual(90 * MINUTE);
    }
  });

  it("let only the person's own browser keep the file, for a day", async () => {
    const { upload } = await linksAt(windowStart);
    expect(new URL(upload).searchParams.get("response-cache-control")).toBe("private, max-age=86400");
  });

  it("are refused for another person's file", async () => {
    vi.setSystemTime(windowStart);
    await expect(handlerOf(getUrl)(ctx, { key: "theirs" })).rejects.toThrow("NOT_FOUND");
    await expect(handlerOf(getUrls)(ctx, { keys: ["mine", "theirs"] })).rejects.toThrow("NOT_FOUND");
    expect(await handlerOf(wallpaperUrl)(ctx, { key: "theirs" })).toBeNull();
    expect((await linksAt(windowStart)).othersInMessage).toBe("https://stored.test/");
  });

  it("leave one-off links at the lifetime they ask for", async () => {
    vi.setSystemTime(windowStart + 12 * MINUTE);
    const link = await Effect.runPromise(signedR2Url("drive/file", SIGNED_URL_TTL_SECONDS));
    expect(expiresAt(link)).toBe(windowStart + 72 * MINUTE);
    expect(new URL(link).searchParams.has("response-cache-control")).toBe(false);
  });
});
