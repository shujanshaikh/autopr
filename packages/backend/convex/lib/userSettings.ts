import type { QueryCtx } from "../_generated/server";
import { userPreferencesFrom } from "./userPreferences";

type UserSettingsCtx = Pick<QueryCtx, "db">;

export function findUserSettings(ctx: UserSettingsCtx, authorId: string) {
  return ctx.db
    .query("userSettings")
    .withIndex("by_author", (q) => q.eq("authorId", authorId))
    .unique();
}

export async function getUserSettingsForAuthor(ctx: UserSettingsCtx, authorId: string) {
  const settings = await findUserSettings(ctx, authorId);

  return {
    favoriteModelKeys: settings?.favoriteModelKeys ?? [],
    ...userPreferencesFrom(settings),
  };
}
