import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";

import { runRoute } from "#/lib/api-route-server";
import { startAuthenticatedGrokDeviceAuthorization } from "#/lib/grok-auth-server";

export const Route = createFileRoute("/api/grok/device/start")({
  server: {
    handlers: {
      POST: ({ request }) => runRoute(request, Effect.map(startAuthenticatedGrokDeviceAuthorization, (flow) => Response.json(flow)), {
        status: 500,
        code: "GROK_AUTHORIZATION_FAILED",
        message: "Could not start Grok authorization.",
      }),
    },
  },
});
