import { v } from "convex/values";
import { Clock, Effect } from "effect";

import type { Doc } from "./_generated/dataModel";
import { mutation, query } from "./_generated/server";
import { currentUserId, dbWrite, runMutationHandler, runQueryHandler } from "./lib/functions";
import { MAX_GIT_INSTRUCTIONS_LENGTH, userPreferencesPatchFields, userPreferencesValidator } from "./lib/userPreferences";
import { findUserSettings, getUserSettingsForAuthor } from "./lib/userSettings";

const userSettingsValidator = v.object({
  favoriteModelKeys: v.array(v.string()),
  ...userPreferencesValidator.fields,
});

const MAX_FAVORITE_MODELS = 50;

const instructionsText = (value: string) => value.trim().slice(0, MAX_GIT_INSTRUCTIONS_LENGTH);

const saveUserSettings = Effect.fnUntraced(function* (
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
    const { commitInstructions, branchInstructions, ...rest } = args;
    const patch = {
      ...rest,
      ...(args.sidebarPages ? { sidebarPages: [...new Set(args.sidebarPages)] } : {}),
      ...(commitInstructions === undefined ? {} : { commitInstructions: instructionsText(commitInstructions) }),
      ...(branchInstructions === undefined ? {} : { branchInstructions: instructionsText(branchInstructions) }),
    };
    return yield* saveUserSettings(authorId, existing, patch);
  })),
});
