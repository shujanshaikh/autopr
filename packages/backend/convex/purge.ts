import { v } from "convex/values";
import { Effect } from "effect";

import { internalMutation } from "./_generated/server";
import { restartStalledPurges, runPurge } from "./lib/cascadeDelete";
import { runMutationHandler } from "./lib/functions";

export const runInternal = internalMutation({
  args: { purgeId: v.id("purges") },
  returns: v.null(),
  handler: (ctx, { purgeId }) => runMutationHandler(ctx, Effect.as(runPurge(purgeId), null)),
});

export const restartStalledInternal = internalMutation({
  args: {},
  returns: v.null(),
  handler: (ctx) => runMutationHandler(ctx, Effect.as(restartStalledPurges, null)),
});
