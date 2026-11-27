import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";

import { ApiError, loadThread, runRoute, searchParams } from "#/lib/api-route-server";
import { agentRunStreamResponse } from "#/lib/trigger-agent-stream-server";

/** The chunk index a reconnect resumes from; anything but a non-negative integer is invalid. */
function parseStartIndex(value: string | undefined) {
  if (value === undefined) return 0;
  const startIndex = Number.parseInt(value, 10);
  return Number.isSafeInteger(startIndex) && startIndex >= 0 ? startIndex : null;
}

const streamRun = Effect.fn("streamAgentRun")(function* (
  request: Request,
  params: { projectId: string; threadId: string; runId: string },
) {
  const query = yield* searchParams("startIndex");
  const startIndex = parseStartIndex(query.startIndex);
  if (startIndex === null) return yield* new ApiError({ status: 400, code: "INVALID_START_INDEX", message: "Invalid startIndex." });

  const { thread } = yield* loadThread(params);
  return yield* agentRunStreamResponse({ thread, runId: params.runId, startIndex, signal: request.signal });
});

export const Route = createFileRoute("/api/project/$projectId/thread/$threadId/agent/$runId/stream")({
  server: {
    handlers: { GET: ({ request, params }) => runRoute(request, streamRun(request, params)) },
  },
});
