import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";

import { stopAgentRun } from "#/lib/agent-run-stop-server";
import { runRoute } from "#/lib/api-route-server";

export const Route = createFileRoute("/api/project/$projectId/thread/$threadId/agent/$runId")({
  server: {
    handlers: {
      POST: ({ request, params }) => runRoute(request, stopAgentRun(params).pipe(
        Effect.map(({ alreadyCompleted }) => Response.json({ ok: true, alreadyCompleted })),
      )),
    },
  },
});
