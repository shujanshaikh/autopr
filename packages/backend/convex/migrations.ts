import { v } from "convex/values";
import { Effect } from "effect";

import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation } from "./_generated/server";
import { dbRead, dbWrite, runMutationHandler, withMutationCtx } from "./lib/functions";

const PAGE_SIZE = 100;

const TABLES = ["boatAccounts", "userSettings"] as const;
type Table = (typeof TABLES)[number];

function retiredPatch(table: Table, row: Doc<Table>) {
  if (table === "boatAccounts") {
    return "preferServer" in row && row.preferServer !== undefined ? { preferServer: undefined } : undefined;
  }
  const pages = "sidebarPages" in row ? row.sidebarPages : undefined;
  return pages?.includes("usage") ? { sidebarPages: pages.filter((page) => page !== "usage") } : undefined;
}

export const retireManagedBoat = internalMutation({
  args: { table: v.optional(v.union(...TABLES.map((table) => v.literal(table)))), cursor: v.optional(v.string()) },
  returns: v.null(),
  handler: (ctx, args): Promise<null> => runMutationHandler(ctx, Effect.gen(function* () {
    const table = args.table ?? TABLES[0];
    const { page, isDone, continueCursor } = yield* dbRead((db) =>
      db.query(table).paginate({ cursor: args.cursor ?? null, numItems: PAGE_SIZE }));
    yield* Effect.forEach(page, (row) => {
      const patch = retiredPatch(table, row);
      return patch ? dbWrite((db) => db.patch(row._id, patch)) : Effect.void;
    }, { discard: true });
    const next = isDone ? { table: TABLES[TABLES.indexOf(table) + 1] } : { table, cursor: continueCursor };
    if (next.table) {
      yield* withMutationCtx((ctx) => ctx.scheduler.runAfter(0, internal.migrations.retireManagedBoat, next));
    }
    return null;
  })),
});
