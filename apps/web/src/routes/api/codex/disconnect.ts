import { createFileRoute } from "@tanstack/react-router";

import { runRoute } from "#/lib/api-route-server";
import { disconnectCodex } from "#/lib/codex-auth-server";

export const Route = createFileRoute("/api/codex/disconnect")({
  server: {
    handlers: {
      POST: ({ request }) => runRoute(request, disconnectCodex(request), {
        status: 500,
        code: "CODEX_DISCONNECT_FAILED",
        message: "Could not disconnect Codex.",
      }),
    },
  },
});
