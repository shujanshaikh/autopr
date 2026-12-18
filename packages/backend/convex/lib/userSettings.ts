import { Clock, Effect } from "effect";

import type { Doc } from "../_generated/dataModel";
import { dbRead, dbWrite } from "./functions";
import { userPreferencesFrom } from "./userPreferences";

export const findUserSettings = (authorId: string) =>
  dbRead((db) => db.query("userSettings").withIndex("by_author", (q) => q.eq("authorId", authorId)).unique());

export const getUserSettingsForAuthor = Effect.fnUntraced(function* (authorId: string) {
  const settings = yield* findUserSettings(authorId);
  return {
    favoriteModelKeys: settings?.favoriteModelKeys ?? [],
    ...userPreferencesFrom(settings),
    wallpaperKeys: settings?.wallpaperKeys ?? [],
    activeWallpaperKey: settings?.activeWallpaperKey ?? null,
  };
});

export const saveUserSettings = Effect.fnUntraced(function* (
  authorId: string,
  existing: Doc<"userSettings"> | null,
  patch: Partial<Omit<Doc<"userSettings">, "_id" | "_creationTime" | "authorId">>,
) {
  const now = yield* Clock.currentTimeMillis;
  if (existing) {
    yield* dbWrite((db) => db.patch(existing._id, { ...patch, updatedAt: now }));
  } else {
    yield* dbWrite((db) => db.insert("userSettings", { authorId, ...patch, createdAt: now, updatedAt: now }));
  }
  return yield* getUserSettingsForAuthor(authorId);
});
