import { describe, expect, it } from "vite-plus/test";

import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { setFavoriteModel } from "./userSettings";

const setFavorite = handlerOf(setFavoriteModel);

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
