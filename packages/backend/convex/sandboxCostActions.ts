"use node";

import { v } from "convex/values";
import { Clock, Effect } from "effect";

import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalAction } from "./_generated/server";
import { runAction, runQuery } from "./lib/action";
import { runNodeAction } from "./lib/nodeRuntime";
import { SandboxCostSync } from "./lib/sandboxCostSync";

export const syncOneSandboxCost = internalAction({
  args: { sandboxId: v.string(), finalize: v.boolean() },
  returns: v.boolean(),
  handler: (ctx, args): Promise<boolean> =>
    runNodeAction(ctx, SandboxCostSync.use((costs) => costs.syncOne(args.sandboxId, args.finalize))),
});

/** Syncs every sandbox cost row with `status` that is due, each in its own action. */
const syncDue = Effect.fnUntraced(function* (status: "active" | "pending_finalization") {
  const rows: Doc<"sandboxCosts">[] = yield* runQuery(internal.sandboxCosts.listDueInternal, {
    now: yield* Clock.currentTimeMillis,
    status,
  });
  yield* Effect.forEach(rows, (row) => runAction(internal.sandboxCostActions.syncOneSandboxCost, {
    sandboxId: row.sandboxId,
    finalize: row.status !== "active",
  }), { concurrency: "unbounded", discard: true });
  return null;
});

export const batchSyncActiveSandboxCosts = internalAction({
  args: {},
  returns: v.null(),
  handler: (ctx): Promise<null> => runNodeAction(ctx, syncDue("active")),
});

export const finalizePendingDeletedSandboxCosts = internalAction({
  args: {},
  returns: v.null(),
  handler: (ctx): Promise<null> => runNodeAction(ctx, syncDue("pending_finalization")),
});
