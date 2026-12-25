import { describe, expect, it, vi } from "vite-plus/test";

const deleted = vi.hoisted(() => [] as string[]);
vi.mock("./lib/r2", async (importOriginal) => {
  const { Effect } = await import("effect");
  return {
    ...await importOriginal<typeof import("./lib/r2")>(),
    cacheableR2Url: (key: string) => Effect.succeed(`https://r2.test/${key}`),
    deleteR2Objects: (keys: ReadonlyArray<string>) => Effect.sync(() => {
      deleted.push(...keys);
    }),
  };
});

import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { MAX_WALLPAPERS } from "./lib/wallpapers";
import { get } from "./userSettings";
import { add, remove, select, url } from "./wallpapers";

const settings = handlerOf(get);
const addWallpaper = handlerOf(add);
const selectWallpaper = handlerOf(select);
const removeWallpaper = handlerOf(remove);
const wallpaperUrl = handlerOf(url);

function context(seed: Parameters<typeof fakeDb>[0] = {}) {
  deleted.length = 0;
  const { db, rows } = fakeDb({
    uploadedImages: [
      { authorId: "owner", key: "hills" },
      { authorId: "owner", key: "sea" },
      { authorId: "someone-else", key: "theirs" },
    ],
    ...seed,
  });
  return { ctx: { db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } } as never, rows };
}

describe("wallpapers", () => {
  it("shows a new wallpaper at once and keeps the earlier ones", async () => {
    const { ctx } = context();
    await addWallpaper(ctx, { key: "hills" });
    await addWallpaper(ctx, { key: "sea" });
    expect(await settings(ctx, {})).toMatchObject({ wallpaperKeys: ["hills", "sea"], activeWallpaperKey: "sea" });

    await selectWallpaper(ctx, { key: "hills" });
    expect(await settings(ctx, {})).toMatchObject({ activeWallpaperKey: "hills" });

    await selectWallpaper(ctx, { key: null });
    expect(await settings(ctx, {})).toMatchObject({ wallpaperKeys: ["hills", "sea"], activeWallpaperKey: null });
  });

  it("deletes the stored image and turns the background off when it was in use", async () => {
    const { ctx, rows } = context();
    await addWallpaper(ctx, { key: "hills" });
    await addWallpaper(ctx, { key: "sea" });

    await removeWallpaper(ctx, { key: "hills" });
    expect(await settings(ctx, {})).toMatchObject({ wallpaperKeys: ["sea"], activeWallpaperKey: "sea" });

    await removeWallpaper(ctx, { key: "sea" });
    expect(await settings(ctx, {})).toMatchObject({ wallpaperKeys: [], activeWallpaperKey: null });
    expect(deleted).toEqual(["hills", "sea"]);
    expect(rows("uploadedImages").map((image) => image.key)).toEqual(["theirs"]);
  });

  it("never deletes an upload that is not a saved wallpaper", async () => {
    const { ctx, rows } = context();
    await removeWallpaper(ctx, { key: "hills" });
    await removeWallpaper(ctx, { key: "theirs" });
    expect(deleted).toEqual([]);
    expect(rows("uploadedImages")).toHaveLength(3);
  });

  it("refuses another person's upload", async () => {
    const { ctx } = context();
    await expect(addWallpaper(ctx, { key: "theirs" })).rejects.toThrow("NOT_FOUND");
    await expect(selectWallpaper(ctx, { key: "theirs" })).rejects.toThrow("NOT_FOUND");
    expect(await wallpaperUrl(ctx, { key: "theirs" })).toBeNull();
    expect(await wallpaperUrl(ctx, { key: "hills" })).toBe("https://r2.test/hills");
  });

  it("stops at the wallpaper limit", async () => {
    const wallpaperKeys = Array.from({ length: MAX_WALLPAPERS }, (_, index) => `saved-${index}`);
    const { ctx } = context({
      uploadedImages: [{ authorId: "owner", key: "hills" }],
      userSettings: [{ authorId: "owner", wallpaperKeys }],
    });
    await expect(addWallpaper(ctx, { key: "hills" })).rejects.toThrow("LIMIT_REACHED");
  });
});
