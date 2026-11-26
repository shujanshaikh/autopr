import { createFileRoute } from "@tanstack/react-router";

import { ApiError, loadThread, respondWithApiErrors } from "#/lib/api-route-server";
import { agentRunStreamResponse } from "#/lib/trigger-agent-stream-server";

function parseStartIndex(request: Request) {
  const value = new URL(request.url).searchParams.get("startIndex");
  if (value === null) {
    return 0;
  }

  const startIndex = Number.parseInt(value, 10);
  return Number.isSafeInteger(startIndex) && startIndex >= 0 ? startIndex : null;
}

async function GET(request: Request, params: { projectId: string; threadId: string; runId: string }) {
  const startIndex = parseStartIndex(request);
  if (startIndex === null) {
    throw new ApiError(400, "INVALID_START_INDEX", "Invalid startIndex.");
  }

  const { thread } = await loadThread(params);
  return agentRunStreamResponse({ thread, runId: params.runId, startIndex, signal: request.signal });
}

export const Route = createFileRoute("/api/project/$projectId/thread/$threadId/agent/$runId/stream")({
  server: {
    handlers: { GET: ({ request, params }) => respondWithApiErrors(() => GET(request, params)) },
  },
});
