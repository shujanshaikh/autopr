import { createFileRoute } from "@tanstack/react-router";

import { flatErrorResponse, toApiError } from "#/lib/api-route-server";
import { startAuthenticatedGrokDeviceAuthorization } from "#/lib/grok-auth-server";

async function POST() {
  try {
    return Response.json(await startAuthenticatedGrokDeviceAuthorization());
  } catch (error) {
    return flatErrorResponse(toApiError(error, {
      status: 500,
      code: "GROK_AUTHORIZATION_FAILED",
      message: "Could not start Grok authorization.",
    }));
  }
}

export const Route = createFileRoute("/api/grok/device/start")({
  server: { handlers: { POST } },
});
