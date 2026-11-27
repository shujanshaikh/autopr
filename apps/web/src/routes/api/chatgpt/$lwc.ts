import { createFileRoute } from "@tanstack/react-router";

import { respondWithApiErrors } from "#/lib/api-route-server";
import { handleChatGPTAuthRequest } from "#/lib/codex-auth-server";

export const Route = createFileRoute("/api/chatgpt/$lwc")({
  server: {
    handlers: {
      GET: ({ request }: { request: Request }) => respondWithApiErrors(() => handleChatGPTAuthRequest(request)),
      POST: ({ request }: { request: Request }) => respondWithApiErrors(() => handleChatGPTAuthRequest(request)),
    },
  },
});
