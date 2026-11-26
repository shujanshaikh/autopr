import { createFileRoute } from "@tanstack/react-router";

import { flatErrorResponse, toApiError } from "#/lib/api-route-server";
import { disconnectAuthenticatedGrok } from "#/lib/grok-auth-server";

async function POST() {
  try {
    await disconnectAuthenticatedGrok();
    return Response.json({ disconnected: true });
  } catch (error) {
    return flatErrorResponse(toApiError(error, {
      status: 500,
      code: "GROK_DISCONNECT_FAILED",
      message: "Could not disconnect Grok.",
    }));
  }
}

export const Route = createFileRoute("/api/grok/disconnect")({
  server: { handlers: { POST } },
});
