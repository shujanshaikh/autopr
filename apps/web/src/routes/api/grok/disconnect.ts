import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";

import { runRoute } from "#/lib/api-route-server";
import { disconnectAuthenticatedGrok } from "#/lib/grok-auth-server";

export const Route = createFileRoute("/api/grok/disconnect")({
  server: {
    handlers: {
      POST: ({ request }) => runRoute(request, Effect.as(disconnectAuthenticatedGrok, Response.json({ disconnected: true })), {
        status: 500,
        code: "GROK_DISCONNECT_FAILED",
        message: "Could not disconnect Grok.",
      }),
    },
  },
});
