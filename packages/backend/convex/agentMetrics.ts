import { query } from "./_generated/server";
import { agentMetricRoleValidator } from "./lib/modelScorecard";
import { loadRoleScorecard } from "./lib/agentMetrics";
import { requireUserId } from "./lib/auth";

export const scorecards = query({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    const [planner, builder] = await Promise.all([
      loadRoleScorecard(ctx, userId, "planner"),
      loadRoleScorecard(ctx, userId, "builder"),
    ]);
    return { planner, builder };
  },
});

export const recommendation = query({
  args: { role: agentMetricRoleValidator },
  handler: async (ctx, args) => (await loadRoleScorecard(ctx, await requireUserId(ctx), args.role)).recommended ?? null,
});
