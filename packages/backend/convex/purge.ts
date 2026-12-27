import { v } from "convex/values";
import { Effect } from "effect";

import { internalMutation } from "./_generated/server";
import { purgeBatch, purgeTargetValidator, schedulePurge, watchPurge } from "./lib/cascadeDelete";
import { runMutationHandler, withMutationCtx } from "./lib/functions";

export const runInternal = internalMutation({
  args: { target: purgeTargetValidator, attempt: v.number() },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const left = yield* purgeBatch(args.target, args.attempt);
    if (left) yield* schedulePurge(left, args.attempt);
    return null;
  })),
});

export const retryInternal = internalMutation({
  args: { jobId: v.id("_scheduled_functions"), target: purgeTargetValidator, attempt: v.number() },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const job = yield* withMutationCtx((ctx) => ctx.db.system.get(args.jobId));
    const state = job?.state.kind;
    if (state === "success") return null;
    if (state === "pending" || state === "inProgress") yield* watchPurge(args.jobId, args.target, args.attempt);
    else yield* schedulePurge(args.target, args.attempt + 1);
    return null;
  })),
});
