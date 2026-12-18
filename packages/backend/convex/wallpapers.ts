import { v } from "convex/values";
import { Effect } from "effect";

import { mutation, query } from "./_generated/server";
import { ClientError } from "./lib/errors";
import { currentUserId, dbRead, dbWrite, runMutationHandler, runQueryHandler } from "./lib/functions";
import { deleteR2Objects, SIGNED_URL_TTL_SECONDS, signedR2Url } from "./lib/r2";
import { findUserSettings, saveUserSettings } from "./lib/userSettings";
import { MAX_WALLPAPERS } from "./lib/wallpapers";

const findOwnedUpload = Effect.fnUntraced(function* (authorId: string, key: string) {
  const upload = yield* dbRead((db) => db.query("uploadedImages").withIndex("by_key", (q) => q.eq("key", key)).unique());
  return upload?.authorId === authorId ? upload : null;
});

export const url = query({
  args: { key: v.string() },
  returns: v.union(v.string(), v.null()),
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const upload = yield* findOwnedUpload(yield* currentUserId, args.key);
    return upload ? yield* signedR2Url(args.key, SIGNED_URL_TTL_SECONDS) : null;
  })),
});

export const add = mutation({
  args: { key: v.string() },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    if (!(yield* findOwnedUpload(authorId, args.key))) return yield* new ClientError({ code: "NOT_FOUND" });
    const settings = yield* findUserSettings(authorId);
    const others = (settings?.wallpaperKeys ?? []).filter((key) => key !== args.key);
    if (others.length >= MAX_WALLPAPERS) {
      return yield* new ClientError({
        code: "LIMIT_REACHED",
        message: `You can keep ${MAX_WALLPAPERS} wallpapers. Delete one to add another.`,
      });
    }
    yield* saveUserSettings(authorId, settings, { wallpaperKeys: [...others, args.key], activeWallpaperKey: args.key });
    return null;
  })),
});

export const select = mutation({
  args: { key: v.union(v.string(), v.null()) },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const settings = yield* findUserSettings(authorId);
    if (args.key !== null && !settings?.wallpaperKeys?.includes(args.key)) {
      return yield* new ClientError({ code: "NOT_FOUND" });
    }
    yield* saveUserSettings(authorId, settings, { activeWallpaperKey: args.key ?? undefined });
    return null;
  })),
});

export const remove = mutation({
  args: { key: v.string() },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const settings = yield* findUserSettings(authorId);
    if (!settings?.wallpaperKeys?.includes(args.key)) return null;
    yield* saveUserSettings(authorId, settings, {
      wallpaperKeys: settings.wallpaperKeys.filter((key) => key !== args.key),
      ...(settings.activeWallpaperKey === args.key ? { activeWallpaperKey: undefined } : {}),
    });
    const upload = yield* findOwnedUpload(authorId, args.key);
    if (upload) {
      yield* dbWrite((db) => db.delete(upload._id));
      yield* deleteR2Objects([args.key]);
    }
    return null;
  })),
});
