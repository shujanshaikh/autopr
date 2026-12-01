import { ConvexError, v } from "convex/values";

import type { DataModel } from "./_generated/dataModel";
import { query } from "./_generated/server";
import { requireUserId } from "./lib/auth";
import { r2, SIGNED_URL_TTL_SECONDS } from "./lib/r2";

export const { generateUploadUrl, syncMetadata } = r2.clientApi<DataModel>({
  checkUpload: async (ctx) => {
    await requireUserId(ctx);
  },
  onUpload: async (ctx, bucket, key) => {
    const authorId = await requireUserId(ctx);
    const now = Date.now();
    const existing = await ctx.db
      .query("uploadedImages")
      .withIndex("by_key", (q) => q.eq("key", key))
      .unique();

    if (existing) {
      if (existing.authorId !== authorId) {
        throw new ConvexError({ code: "UNAUTHORIZED" });
      }

      await ctx.db.patch(existing._id, {
        bucket,
        updatedAt: now,
      });
      return;
    }

    await ctx.db.insert("uploadedImages", {
      authorId,
      key,
      bucket,
      createdAt: now,
      updatedAt: now,
    });
  },
});

export const getUrl = query({
  args: {
    key: v.string(),
  },
  returns: v.string(),
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const upload = await ctx.db
      .query("uploadedImages")
      .withIndex("by_key", (q) => q.eq("key", args.key))
      .unique();

    if (!upload || upload.authorId !== authorId) {
      throw new ConvexError({ code: "NOT_FOUND" });
    }

    return await r2.getUrl(args.key, {
      expiresIn: SIGNED_URL_TTL_SECONDS,
    });
  },
});

export const getUrls = query({
  args: {
    keys: v.array(v.string()),
  },
  returns: v.record(v.string(), v.string()),
  handler: async (ctx, args) => {
    const authorId = await requireUserId(ctx);
    const uniqueKeys = Array.from(new Set(args.keys));
    const entries = await Promise.all(uniqueKeys.map(async (key) => {
      const upload = await ctx.db
        .query("uploadedImages")
        .withIndex("by_key", (q) => q.eq("key", key))
        .unique();

      if (!upload || upload.authorId !== authorId) {
        throw new ConvexError({ code: "NOT_FOUND" });
      }

      const url = await r2.getUrl(key, {
        expiresIn: SIGNED_URL_TTL_SECONDS,
      });
      return [key, url] as const;
    }));

    return Object.fromEntries(entries);
  },
});
