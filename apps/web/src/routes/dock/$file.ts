import { createFileRoute } from "@tanstack/react-router";

import { runRoute } from "#/lib/api-route-server";
import { dockDownload } from "#/lib/dock-download-server";

export const Route = createFileRoute("/dock/$file")({
  server: {
    handlers: { GET: ({ request, params }) => runRoute(request, dockDownload(params.file)) },
  },
});
