import type { QueryCtx } from "../_generated/server";
import { userPreferencesFrom } from "./userPreferences";

type UserSettingsCtx = Pick<QueryCtx, "db">;

export async function getUserSettingsForAuthor(ctx: UserSettingsCtx, authorId: string) {
  const settings = await ctx.db
    .query("userSettings")
    .withIndex("by_author", (q) => q.eq("authorId", authorId))
    .unique();

  return {
    favoriteModelKeys: settings?.favoriteModelKeys ?? [],
    ...userPreferencesFrom(settings),
  };
}
