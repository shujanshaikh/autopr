import { createFileRoute } from "@tanstack/react-router";

import { runRoute } from "#/lib/api-route-server";
import { startBoatConnect } from "#/lib/boat-connect-server";

export const Route = createFileRoute("/api/boat/connect")({
  server: {
    handlers: {
      GET: ({ request }) => runRoute(request, startBoatConnect(request), {
        status: 500,
        code: "BOAT_CONNECT_FAILED",
        message: "Could not start connecting Boat.",
      }),
    },
  },
});
