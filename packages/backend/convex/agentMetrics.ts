import { query } from "./_generated/server";
import { loadRoleScorecard } from "./lib/agentMetrics";
import { requireUserId } from "./lib/auth";

export const scorecards = query({
  args: {},
  handler: async (ctx) => {
    const userId = await requireUserId(ctx);
    return { builder: await loadRoleScorecard(ctx, userId, "builder") };
  },
});
