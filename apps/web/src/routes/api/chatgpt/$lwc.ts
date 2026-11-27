import { createFileRoute } from "@tanstack/react-router";

import { runRoute } from "#/lib/api-route-server";
import { handleChatGPTAuthRequest } from "#/lib/codex-auth-server";

const handler = ({ request }: { request: Request }) => runRoute(request, handleChatGPTAuthRequest(request));

export const Route = createFileRoute("/api/chatgpt/$lwc")({
  server: {
    handlers: { GET: handler, POST: handler },
  },
});
