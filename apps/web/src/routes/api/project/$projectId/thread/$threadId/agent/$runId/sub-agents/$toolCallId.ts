import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";

import { ApiError, loadThread, runRoute, searchParams } from "#/lib/api-route-server";
import { agentRunStreamResponse, parseStartIndex } from "#/lib/trigger-agent-stream-server";

const streamSubAgent = Effect.fn("streamSubAgent")(function* (
  request: Request,
  params: { projectId: string; threadId: string; runId: string; toolCallId: string },
) {
  const query = yield* searchParams("startIndex");
  const startIndex = parseStartIndex(query.startIndex);
  if (startIndex === null) return yield* new ApiError({ status: 400, code: "INVALID_START_INDEX", message: "Invalid startIndex." });

  const { thread } = yield* loadThread(params);
  return yield* agentRunStreamResponse({
    thread,
    runId: params.runId,
    startIndex,
    signal: request.signal,
    subAgentToolCallId: params.toolCallId,
  });
});

export const Route = createFileRoute("/api/project/$projectId/thread/$threadId/agent/$runId/sub-agents/$toolCallId")({
  server: {
    handlers: { GET: ({ request, params }) => runRoute(request, streamSubAgent(request, params)) },
  },
});
