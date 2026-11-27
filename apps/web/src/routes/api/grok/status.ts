import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";

import { runRoute } from "#/lib/api-route-server";
import { getAuthenticatedGrokConnectionStatus } from "#/lib/grok-auth-server";

export const Route = createFileRoute("/api/grok/status")({
  server: {
    handlers: {
      GET: ({ request }) => runRoute(request, Effect.map(getAuthenticatedGrokConnectionStatus, (status) => Response.json(status)), {
        status: 500,
        code: "GROK_STATUS_FAILED",
        message: "Could not load Grok connection status.",
      }),
    },
  },
});
