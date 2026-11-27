import { createFileRoute } from "@tanstack/react-router";

import { flatErrorResponse, toApiError } from "#/lib/api-route-server";
import { getCodexConnectionStatus } from "#/lib/codex-auth-server";

async function GET({ request }: { request: Request }) {
  try {
    return Response.json(await getCodexConnectionStatus(request));
  } catch (error) {
    return flatErrorResponse(toApiError(error, {
      status: 500,
      code: "CODEX_STATUS_FAILED",
      message: "Could not load Codex connection status.",
    }));
  }
}

export const Route = createFileRoute("/api/codex/status")({
  server: {
    handlers: { GET },
  },
});
