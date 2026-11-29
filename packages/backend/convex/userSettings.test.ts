import { describe, expect, it } from "vite-plus/test";

import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { get, setFavoriteModel, setPreferences } from "./userSettings";

const setFavorite = handlerOf(setFavoriteModel);
const setPrefs = handlerOf(setPreferences);
const getSettings = handlerOf(get);

function context(favoriteModelKeys?: string[]) {
  const { db, rows } = fakeDb({
    userSettings: favoriteModelKeys ? [{ authorId: "owner", favoriteModelKeys, createdAt: 1, updatedAt: 1 }] : [],
  });
  const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } };
  return { ctx, rows: () => rows("userSettings") };
}

describe("favorite models", () => {
  it("creates settings on the first favorite and lists it", async () => {
    const { ctx, rows } = context();
    await setFavorite(ctx, { modelKey: "xai:grok-4", favorite: true });

    expect(rows()).toHaveLength(1);
    expect(rows()[0]?.favoriteModelKeys).toEqual(["xai:grok-4"]);
  });

  it("adds without duplicates and removes a favorite", async () => {
    const { ctx, rows } = context(["openai-codex:gpt-6-sol", "xai:grok-4"]);
    await setFavorite(ctx, { modelKey: "xai:grok-4", favorite: true });
    expect(rows()[0]?.favoriteModelKeys).toEqual(["openai-codex:gpt-6-sol", "xai:grok-4"]);

    await setFavorite(ctx, { modelKey: "openai-codex:gpt-6-sol", favorite: false });
    expect(rows()[0]?.favoriteModelKeys).toEqual(["xai:grok-4"]);
  });
});

describe("preferences", () => {
  it("returns defaults before anything is saved", async () => {
    const { ctx } = context();
    expect(await getSettings(ctx, {})).toMatchObject({
      sidebarPages: ["pulls"],
      sidebarPagesAtTop: false,
      scrollMessagesToTop: true,
      enterBehavior: "queue",
      modEnterBehavior: "interrupt",
      altEnterBehavior: "queue",
    });
  });

  it("saves only the fields it is given and dedupes sidebar pages", async () => {
    const { ctx, rows } = context(["xai:grok-4"]);
    await setPrefs(ctx, { enterBehavior: "newline", sidebarPages: ["drive", "drive", "usage"] });
    const settings = await setPrefs(ctx, { scrollMessagesToTop: false });

    expect(rows()).toHaveLength(1);
    expect(settings).toMatchObject({
      favoriteModelKeys: ["xai:grok-4"],
      sidebarPages: ["drive", "usage"],
      scrollMessagesToTop: false,
      enterBehavior: "newline",
      modEnterBehavior: "interrupt",
    });
  });
});
