import { v } from "convex/values";

import { mutation, query } from "./_generated/server";
import { requireUserId } from "./lib/auth";
import { userPreferencesPatchFields, userPreferencesValidator } from "./lib/userPreferences";
import { getUserSettingsForAuthor } from "./lib/userSettings";

const userSettingsValidator = v.object({
  demoRecordingExperimentEnabled: v.boolean(),
  favoriteModelKeys: v.array(v.string()),
  ...userPreferencesValidator.fields,
});

const MAX_FAVORITE_MODELS = 50;

export const get = query({
  args: {},
  returns: userSettingsValidator,
  handler: async (ctx) => {
    const authorId = await requireUserId(ctx);

    return getUserSettingsForAuthor(ctx, authorId);
  },
});

export const setDemoRecordingExperimentEnabled = mutation({
  args: {
    enabled: v.boolean(),
  },
  returns: userSettingsValidator,
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const now = Date.now();
    const existing = await ctx.db
      .query("userSettings")
      .withIndex("by_author", (q) => q.eq("authorId", authorId))
      .unique();

    if (existing) {
      await ctx.db.patch(existing._id, {
        demoRecordingExperimentEnabled: args.enabled,
        updatedAt: now,
      });
    } else {
      await ctx.db.insert("userSettings", {
        authorId,
        demoRecordingExperimentEnabled: args.enabled,
        createdAt: now,
        updatedAt: now,
      });
    }

    return getUserSettingsForAuthor(ctx, authorId);
  },
});

export const setFavoriteModel = mutation({
  args: {
    modelKey: v.string(),
    favorite: v.boolean(),
  },
  returns: userSettingsValidator,
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const now = Date.now();
    const existing = await ctx.db
      .query("userSettings")
      .withIndex("by_author", (q) => q.eq("authorId", authorId))
      .unique();
    const current = existing?.favoriteModelKeys ?? [];
    const favoriteModelKeys = args.favorite
      ? [...current.filter((key) => key !== args.modelKey), args.modelKey].slice(-MAX_FAVORITE_MODELS)
      : current.filter((key) => key !== args.modelKey);

    if (existing) {
      await ctx.db.patch(existing._id, { favoriteModelKeys, updatedAt: now });
    } else {
      await ctx.db.insert("userSettings", { authorId, favoriteModelKeys, createdAt: now, updatedAt: now });
    }

    return getUserSettingsForAuthor(ctx, authorId);
  },
});

export const setPreferences = mutation({
  args: userPreferencesPatchFields,
  returns: userSettingsValidator,
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const now = Date.now();
    const existing = await ctx.db
      .query("userSettings")
      .withIndex("by_author", (q) => q.eq("authorId", authorId))
      .unique();
    const patch = args.sidebarPages ? { ...args, sidebarPages: [...new Set(args.sidebarPages)] } : args;

    if (existing) {
      await ctx.db.patch(existing._id, { ...patch, updatedAt: now });
    } else {
      await ctx.db.insert("userSettings", { authorId, ...patch, createdAt: now, updatedAt: now });
    }

    return getUserSettingsForAuthor(ctx, authorId);
  },
});
