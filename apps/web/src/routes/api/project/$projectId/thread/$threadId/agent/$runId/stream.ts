import { MERGED_PARAM } from "@autopr/shared/run-stream";
import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";

import { ApiError, loadThread, runRoute, searchParams } from "#/lib/api-route-server";
import { agentRunStreamResponse, parseStartIndex } from "#/lib/trigger-agent-stream-server";

const streamRun = Effect.fn("streamAgentRun")(function* (
  request: Request,
  params: { projectId: string; threadId: string; runId: string },
) {
  const query = yield* searchParams("startIndex", MERGED_PARAM);
  const startIndex = parseStartIndex(query.startIndex);
  if (startIndex === null) return yield* new ApiError({ status: 400, code: "INVALID_START_INDEX", message: "Invalid startIndex." });

  const { thread } = yield* loadThread(params);
  return yield* agentRunStreamResponse({ thread, runId: params.runId, startIndex, merged: query[MERGED_PARAM] === "1", signal: request.signal });
});

export const Route = createFileRoute("/api/project/$projectId/thread/$threadId/agent/$runId/stream")({
  server: {
    handlers: { GET: ({ request, params }) => runRoute(request, streamRun(request, params)) },
  },
});
