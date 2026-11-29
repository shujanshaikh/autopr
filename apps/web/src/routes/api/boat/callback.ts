import { createFileRoute } from "@tanstack/react-router";

import { runRoute } from "#/lib/api-route-server";
import { finishBoatConnect } from "#/lib/boat-connect-server";

export const Route = createFileRoute("/api/boat/callback")({
  server: {
    handlers: {
      GET: ({ request }) => runRoute(request, finishBoatConnect(request), {
        status: 500,
        code: "BOAT_CONNECT_FAILED",
        message: "Could not connect Boat.",
      }),
    },
  },
});
