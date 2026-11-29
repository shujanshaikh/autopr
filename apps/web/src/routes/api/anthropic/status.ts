import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";

import { getAnthropicConnectionStatus } from "#/lib/anthropic-model-server";
import { runRoute } from "#/lib/api-route-server";
import { WorkOSSession } from "#/lib/workos-session";

export const Route = createFileRoute("/api/anthropic/status")({
  server: {
    handlers: {
      GET: ({ request }) => runRoute(request, WorkOSSession.use((session) => session.requireAuth).pipe(
        Effect.andThen(getAnthropicConnectionStatus),
        Effect.map((status) => Response.json(status)),
      ), {
        status: 500,
        code: "ANTHROPIC_STATUS_FAILED",
        message: "Could not load Claude API status.",
      }),
    },
  },
});
