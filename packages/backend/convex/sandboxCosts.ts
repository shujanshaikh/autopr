import { v } from "convex/values";
import { Clock, Effect } from "effect";

import { internal } from "./_generated/api";
import { internalMutation, internalQuery, query } from "./_generated/server";
import { boundedError } from "./lib/errors";
import { currentUserId, dbRead, dbWrite, runMutationHandler, runQueryHandler, withMutationCtx } from "./lib/functions";

const ACTIVE_SYNC_INTERVAL_MS = 5 * 60_000;
const FINALIZATION_DELAYS_MS = [60_000, 5 * 60_000, 15 * 60_000, 60 * 60_000];
const FINALIZATION_WINDOW_MS = 24 * 60 * 60_000;

function nextFinalizationDelay(attempts: number) {
  return FINALIZATION_DELAYS_MS[Math.min(attempts, FINALIZATION_DELAYS_MS.length - 1)] ?? 60 * 60_000;
}

const findBySandboxId = (sandboxId: string) =>
  dbRead((db) => db.query("sandboxCosts").withIndex("by_sandbox_id", (q) => q.eq("sandboxId", sandboxId)).unique());

export const upsertWhenSandboxReadyInternal = internalMutation({
  args: {
    authorId: v.string(),
    projectId: v.string(),
    threadId: v.optional(v.string()),
    sandboxId: v.string(),
    sandboxName: v.optional(v.string()),
    repoFullName: v.optional(v.string()),
    sandboxCreatedAt: v.number(),
  },
  returns: v.null(),
  handler: (ctx, args): Promise<null> => runMutationHandler(ctx, Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const existing = yield* findBySandboxId(args.sandboxId);

    if (existing) {
      yield* dbWrite((db) => db.patch(existing._id, {
        authorId: args.authorId,
        projectId: args.projectId,
        sandboxName: args.sandboxName,
        repoFullName: args.repoFullName,
        status: "active",
        deletedAt: undefined,
        finalizedAt: undefined,
        syncError: undefined,
        nextSyncAt: now,
        updatedAt: now,
      }));
    } else {
      yield* dbWrite((db) => db.insert("sandboxCosts", {
        authorId: args.authorId,
        projectId: args.projectId,
        threadId: args.threadId,
        sandboxId: args.sandboxId,
        sandboxName: args.sandboxName,
        repoFullName: args.repoFullName,
        status: "active",
        sandboxCreatedAt: args.sandboxCreatedAt,
        finalizationAttempts: 0,
        nextSyncAt: now,
        createdAt: now,
        updatedAt: now,
      }));
    }

    yield* withMutationCtx((ctx) => ctx.scheduler.runAfter(0, internal.sandboxCostActions.syncOneSandboxCost, {
      sandboxId: args.sandboxId,
      finalize: false,
    }));
    return null;
  })),
});

export const getBySandboxIdInternal = internalQuery({
  args: { sandboxId: v.string() },
  handler: (ctx, args) => runQueryHandler(ctx, findBySandboxId(args.sandboxId)),
});

export const listDueInternal = internalQuery({
  args: { now: v.number(), status: v.union(v.literal("active"), v.literal("pending_finalization")) },
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const rows = yield* dbRead((db) => db
      .query("sandboxCosts")
      .withIndex("by_next_sync", (q) => q.gte("nextSyncAt", 0).lte("nextSyncAt", args.now))
      .collect());
    return rows.filter((row) => row.status === args.status);
  })),
});

export const recordSyncSuccessInternal = internalMutation({
  args: {
    sandboxId: v.string(),
    totalPrice: v.optional(v.number()),
    finalize: v.boolean(),
  },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const row = yield* findBySandboxId(args.sandboxId);
    if (!row || row.status === "finalized") return null;
    const now = yield* Clock.currentTimeMillis;
    const totalPrice = args.totalPrice ?? row.latestTotalPrice ?? 0;
    yield* dbWrite((db) => db.patch(row._id, args.finalize
      ? {
          latestTotalPrice: totalPrice,
          finalTotalPrice: totalPrice,
          status: "finalized",
          lastSyncedAt: now,
          finalizedAt: now,
          syncError: undefined,
          nextSyncAt: undefined,
          updatedAt: now,
        }
      : {
          latestTotalPrice: Math.max(totalPrice, row.latestTotalPrice ?? 0),
          lastSyncedAt: now,
          syncError: undefined,
          nextSyncAt: now + ACTIVE_SYNC_INTERVAL_MS,
          updatedAt: now,
        }));
    return null;
  })),
});

export const recordSyncFailureInternal = internalMutation({
  args: {
    sandboxId: v.string(),
    error: v.string(),
    finalize: v.boolean(),
  },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const row = yield* findBySandboxId(args.sandboxId);
    if (!row || row.status === "finalized" || (args.finalize && row.status !== "pending_finalization")) return null;
    const now = yield* Clock.currentTimeMillis;
    const attempts = args.finalize ? row.finalizationAttempts + 1 : row.finalizationAttempts;
    const nextSyncAt = args.finalize
      ? row.deletedAt && now - row.deletedAt < FINALIZATION_WINDOW_MS
        ? now + nextFinalizationDelay(row.finalizationAttempts)
        : undefined
      : now + ACTIVE_SYNC_INTERVAL_MS;
    yield* dbWrite((db) => db.patch(row._id, {
      syncError: boundedError(args.error),
      finalizationAttempts: attempts,
      nextSyncAt,
      updatedAt: now,
    }));
    return null;
  })),
});

export const markPendingFinalizationInternal = internalMutation({
  args: {
    authorId: v.string(),
    projectId: v.string(),
    sandboxId: v.string(),
    sandboxName: v.optional(v.string()),
    repoFullName: v.optional(v.string()),
    sandboxCreatedAt: v.number(),
    latestTotalPrice: v.optional(v.number()),
  },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const row = yield* findBySandboxId(args.sandboxId);
    const now = yield* Clock.currentTimeMillis;
    if (!row) {
      yield* dbWrite((db) => db.insert("sandboxCosts", {
        authorId: args.authorId,
        projectId: args.projectId,
        sandboxId: args.sandboxId,
        sandboxName: args.sandboxName,
        repoFullName: args.repoFullName,
        status: "pending_finalization",
        latestTotalPrice: args.latestTotalPrice,
        sandboxCreatedAt: args.sandboxCreatedAt,
        deletedAt: now,
        finalizationAttempts: 0,
        nextSyncAt: now + FINALIZATION_DELAYS_MS[0],
        createdAt: now,
        updatedAt: now,
      }));
      return null;
    }
    if (row.status === "finalized") {
      if (args.latestTotalPrice !== undefined && args.latestTotalPrice > (row.finalTotalPrice ?? 0)) {
        const latestTotalPrice = args.latestTotalPrice;
        yield* dbWrite((db) => db.patch(row._id, { latestTotalPrice, finalTotalPrice: latestTotalPrice, updatedAt: now }));
      }
      return null;
    }
    yield* dbWrite((db) => db.patch(row._id, {
      status: "pending_finalization",
      latestTotalPrice: args.latestTotalPrice === undefined
        ? row.latestTotalPrice
        : Math.max(args.latestTotalPrice, row.latestTotalPrice ?? 0),
      deletedAt: row.deletedAt ?? now,
      nextSyncAt: now + FINALIZATION_DELAYS_MS[0],
      updatedAt: now,
    }));
    return null;
  })),
});

export const listForCurrentUser = query({
  args: {},
  handler: (ctx) => runQueryHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    return yield* dbRead((db) => db
      .query("sandboxCosts")
      .withIndex("by_author", (q) => q.eq("authorId", authorId))
      .order("desc")
      .collect());
  })),
});
