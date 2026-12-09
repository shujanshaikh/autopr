import { Effect } from "effect";

import { dbRead } from "./functions";
import { userPreferencesFrom } from "./userPreferences";

export const findUserSettings = (authorId: string) =>
  dbRead((db) => db.query("userSettings").withIndex("by_author", (q) => q.eq("authorId", authorId)).unique());

export const getUserSettingsForAuthor = Effect.fnUntraced(function* (authorId: string) {
  const settings = yield* findUserSettings(authorId);
  return {
    favoriteModelKeys: settings?.favoriteModelKeys ?? [],
    ...userPreferencesFrom(settings),
  };
});
