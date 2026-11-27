import { ConvexError } from "convex/values";

import type { QueryCtx } from "../_generated/server";
import type { ProjectSettings } from "./projectSettings";

type UserSettingsCtx = Pick<QueryCtx, "db">;
type UserSettings = Awaited<ReturnType<typeof getUserSettingsForAuthor>>;

export async function getUserSettingsForAuthor(ctx: UserSettingsCtx, authorId: string) {
  const settings = await ctx.db
    .query("userSettings")
    .withIndex("by_author", (q) => q.eq("authorId", authorId))
    .unique();

  return {
    demoRecordingExperimentEnabled: Boolean(settings?.demoRecordingExperimentEnabled),
  };
}

/**
 * A new thread records a demo by default when its project asks for it and the
 * author still has the Labs experiment. Turning Labs off later must not block
 * new threads, so this never throws.
 */
export function projectDemoDefault(settings: ProjectSettings, userSettings: UserSettings) {
  return settings.demoEnabled && userSettings.demoRecordingExperimentEnabled;
}

/**
 * Every explicit request to record a demo needs computer use and the Labs
 * experiment. `computerUseEnabled` is undefined for threads created before
 * thread settings existed, which keep computer use.
 */
export async function requireDemoAllowed(ctx: UserSettingsCtx, authorId: string, computerUseEnabled: boolean | undefined) {
  if (computerUseEnabled === false) throw new ConvexError({ code: "COMPUTER_USE_DISABLED" });
  if (!(await getUserSettingsForAuthor(ctx, authorId)).demoRecordingExperimentEnabled) {
    throw new ConvexError({ code: "DEMO_RECORDING_EXPERIMENT_DISABLED" });
  }
}
