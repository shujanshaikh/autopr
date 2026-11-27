import { createFileRoute } from "@tanstack/react-router";

import { flatErrorResponse, toApiError } from "#/lib/api-route-server";
import { disconnectCodex } from "#/lib/codex-auth-server";

async function POST({ request }: { request: Request }) {
  try {
    return await disconnectCodex(request);
  } catch (error) {
    return flatErrorResponse(toApiError(error, {
      status: 500,
      code: "CODEX_DISCONNECT_FAILED",
      message: "Could not disconnect Codex.",
    }));
  }
}

export const Route = createFileRoute("/api/codex/disconnect")({
  server: {
    handlers: { POST },
  },
});
