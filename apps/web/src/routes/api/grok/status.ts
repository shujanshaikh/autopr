import { createFileRoute } from "@tanstack/react-router";

import { flatErrorResponse, toApiError } from "#/lib/api-route-server";
import { getAuthenticatedGrokConnectionStatus } from "#/lib/grok-auth-server";

async function GET() {
  try {
    return Response.json(await getAuthenticatedGrokConnectionStatus());
  } catch (error) {
    return flatErrorResponse(toApiError(error, {
      status: 500,
      code: "GROK_STATUS_FAILED",
      message: "Could not load Grok connection status.",
    }));
  }
}

export const Route = createFileRoute("/api/grok/status")({
  server: { handlers: { GET } },
});
