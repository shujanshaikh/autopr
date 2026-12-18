import { v } from "convex/values";
import { Effect } from "effect";

import { mutation, query } from "./_generated/server";
import { currentUserId, runMutationHandler, runQueryHandler } from "./lib/functions";
import { userPreferencesPatchFields, userPreferencesValidator } from "./lib/userPreferences";
import { findUserSettings, getUserSettingsForAuthor, saveUserSettings } from "./lib/userSettings";

const userSettingsValidator = v.object({
  favoriteModelKeys: v.array(v.string()),
  ...userPreferencesValidator.fields,
  wallpaperKeys: v.array(v.string()),
  activeWallpaperKey: v.union(v.string(), v.null()),
});

const MAX_FAVORITE_MODELS = 50;

export const get = query({
  args: {},
  returns: userSettingsValidator,
  handler: (ctx) => runQueryHandler(ctx, Effect.flatMap(currentUserId, getUserSettingsForAuthor)),
});

export const setFavoriteModel = mutation({
  args: {
    modelKey: v.string(),
    favorite: v.boolean(),
  },
  returns: userSettingsValidator,
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const existing = yield* findUserSettings(authorId);
    const current = existing?.favoriteModelKeys ?? [];
    const favoriteModelKeys = args.favorite
      ? [...current.filter((key) => key !== args.modelKey), args.modelKey].slice(-MAX_FAVORITE_MODELS)
      : current.filter((key) => key !== args.modelKey);
    return yield* saveUserSettings(authorId, existing, { favoriteModelKeys });
  })),
});

export const setPreferences = mutation({
  args: userPreferencesPatchFields,
  returns: userSettingsValidator,
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const existing = yield* findUserSettings(authorId);
    const patch = args.sidebarPages ? { ...args, sidebarPages: [...new Set(args.sidebarPages)] } : args;
    return yield* saveUserSettings(authorId, existing, patch);
  })),
});
