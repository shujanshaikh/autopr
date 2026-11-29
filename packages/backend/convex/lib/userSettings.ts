import { ConvexError } from "convex/values";

import type { QueryCtx } from "../_generated/server";
import type { ProjectSettings } from "./projectSettings";
import { userPreferencesFrom } from "./userPreferences";

type UserSettingsCtx = Pick<QueryCtx, "db">;
type UserSettings = Awaited<ReturnType<typeof getUserSettingsForAuthor>>;

export async function getUserSettingsForAuthor(ctx: UserSettingsCtx, authorId: string) {
  const settings = await ctx.db
    .query("userSettings")
    .withIndex("by_author", (q) => q.eq("authorId", authorId))
    .unique();

  return {
    demoRecordingExperimentEnabled: Boolean(settings?.demoRecordingExperimentEnabled),
    favoriteModelKeys: settings?.favoriteModelKeys ?? [],
    ...userPreferencesFrom(settings),
  };
}

export function projectDemoDefault(settings: ProjectSettings, userSettings: UserSettings) {
  return settings.demoEnabled && userSettings.demoRecordingExperimentEnabled;
}

export async function requireDemoAllowed(ctx: UserSettingsCtx, authorId: string, computerUseEnabled: boolean | undefined) {
  if (computerUseEnabled === false) throw new ConvexError({ code: "COMPUTER_USE_DISABLED" });
  if (!(await getUserSettingsForAuthor(ctx, authorId)).demoRecordingExperimentEnabled) {
    throw new ConvexError({ code: "DEMO_RECORDING_EXPERIMENT_DISABLED" });
  }
}
