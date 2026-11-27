import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";

import { runRoute } from "#/lib/api-route-server";
import { getCodexConnectionStatus } from "#/lib/codex-auth-server";

export const Route = createFileRoute("/api/codex/status")({
  server: {
    handlers: {
      GET: ({ request }) => runRoute(request, Effect.map(getCodexConnectionStatus(request), (status) => Response.json(status)), {
        status: 500,
        code: "CODEX_STATUS_FAILED",
        message: "Could not load Codex connection status.",
      }),
    },
  },
});
