import { Effect } from "effect";

import { query } from "./_generated/server";
import { loadRoleScorecard } from "./lib/agentMetrics";
import { currentUserId, runQueryHandler } from "./lib/functions";

export const scorecards = query({
  args: {},
  handler: (ctx) => runQueryHandler(ctx, Effect.gen(function* () {
    const userId = yield* currentUserId;
    return { builder: yield* loadRoleScorecard(userId, "builder") };
  })),
});
