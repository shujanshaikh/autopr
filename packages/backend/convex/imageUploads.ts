import { v } from "convex/values";
import { Clock, Effect } from "effect";

import type { DataModel } from "./_generated/dataModel";
import { query } from "./_generated/server";
import { ClientError } from "./lib/errors";
import { convexPromise, currentUserId, dbRead, dbWrite, runMutationHandler, runQueryHandler } from "./lib/functions";
import { r2, SIGNED_URL_TTL_SECONDS } from "./lib/r2";

const ownedUploadUrl = Effect.fnUntraced(function* (authorId: string, key: string) {
  const upload = yield* dbRead((db) => db.query("uploadedImages").withIndex("by_key", (q) => q.eq("key", key)).unique());
  if (!upload || upload.authorId !== authorId) {
    return yield* new ClientError({ code: "NOT_FOUND" });
  }
  return yield* convexPromise(() => r2.getUrl(key, { expiresIn: SIGNED_URL_TTL_SECONDS }));
});

export const { generateUploadUrl, syncMetadata } = r2.clientApi<DataModel>({
  checkUpload: (ctx) => runQueryHandler(ctx, Effect.asVoid(currentUserId)),
  onUpload: (ctx, bucket, key) => runMutationHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const now = yield* Clock.currentTimeMillis;
    const existing = yield* dbRead((db) => db.query("uploadedImages").withIndex("by_key", (q) => q.eq("key", key)).unique());

    if (existing) {
      if (existing.authorId !== authorId) {
        return yield* new ClientError({ code: "UNAUTHORIZED" });
      }
      yield* dbWrite((db) => db.patch(existing._id, { bucket, updatedAt: now }));
      return;
    }

    yield* dbWrite((db) => db.insert("uploadedImages", {
      authorId,
      key,
      bucket,
      createdAt: now,
      updatedAt: now,
    }));
  })),
});

export const getUrl = query({
  args: {
    key: v.string(),
  },
  returns: v.string(),
  handler: (ctx, args) => runQueryHandler(ctx, Effect.flatMap(currentUserId, (authorId) => ownedUploadUrl(authorId, args.key))),
});

export const getUrls = query({
  args: {
    keys: v.array(v.string()),
  },
  returns: v.array(v.object({ key: v.string(), url: v.string() })),
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    return yield* Effect.forEach(
      new Set(args.keys),
      (key) => Effect.map(ownedUploadUrl(authorId, key), (url) => ({ key, url })),
      { concurrency: "unbounded" },
    );
  })),
});
