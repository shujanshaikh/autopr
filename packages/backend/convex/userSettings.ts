import { v } from "convex/values";

import type { Doc } from "./_generated/dataModel";
import { mutation, type MutationCtx, query } from "./_generated/server";
import { requireUserId } from "./lib/auth";
import { userPreferencesPatchFields, userPreferencesValidator } from "./lib/userPreferences";
import { findUserSettings, getUserSettingsForAuthor } from "./lib/userSettings";

const userSettingsValidator = v.object({
  favoriteModelKeys: v.array(v.string()),
  ...userPreferencesValidator.fields,
});

const MAX_FAVORITE_MODELS = 50;

async function saveUserSettings(
  ctx: MutationCtx,
  authorId: string,
  existing: Doc<"userSettings"> | null,
  patch: Partial<Omit<Doc<"userSettings">, "_id" | "_creationTime" | "authorId">>,
) {
  const now = Date.now();
  if (existing) {
    await ctx.db.patch(existing._id, { ...patch, updatedAt: now });
  } else {
    await ctx.db.insert("userSettings", { authorId, ...patch, createdAt: now, updatedAt: now });
  }

  return getUserSettingsForAuthor(ctx, authorId);
}

export const get = query({
  args: {},
  returns: userSettingsValidator,
  handler: async (ctx) => {
    const authorId = await requireUserId(ctx);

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
    const existing = await findUserSettings(ctx, authorId);
    const current = existing?.favoriteModelKeys ?? [];
    const favoriteModelKeys = args.favorite
      ? [...current.filter((key) => key !== args.modelKey), args.modelKey].slice(-MAX_FAVORITE_MODELS)
      : current.filter((key) => key !== args.modelKey);

    return saveUserSettings(ctx, authorId, existing, { favoriteModelKeys });
  },
});

export const setPreferences = mutation({
  args: userPreferencesPatchFields,
  returns: userSettingsValidator,
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const existing = await findUserSettings(ctx, authorId);
    const patch = args.sidebarPages ? { ...args, sidebarPages: [...new Set(args.sidebarPages)] } : args;

    return saveUserSettings(ctx, authorId, existing, patch);
  },
});
