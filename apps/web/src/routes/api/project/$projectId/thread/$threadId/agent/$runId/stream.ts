import { createFileRoute } from "@tanstack/react-router";
import { createUIMessageStreamResponse } from "ai";

import { ApiError, flatErrorResponse, loadThread } from "#/lib/api-route-server";
import {
  isTriggerNotFoundError,
  lookupTriggerAgentRun,
  reconcileThreadWithTriggerRun,
} from "#/lib/trigger-agent-run-server";
import {
  emptyUIMessageStream,
  finishedUIMessageStream,
  isTriggerRunVisibilityPending,
  readAgentUIMessageStream,
} from "#/lib/trigger-agent-stream-server";
import { agentProjectTag, agentThreadTag } from "#/lib/trigger-agent-contract";

function parseStartIndex(request: Request) {
  const value = new URL(request.url).searchParams.get("startIndex");
  if (value === null) {
    return 0;
  }

  const startIndex = Number.parseInt(value, 10);
  return Number.isSafeInteger(startIndex) && startIndex >= 0 ? startIndex : null;
}

/** Streams a run's UI message chunks from `startIndex`, so a client can reconnect mid-run. */
async function GET(request: Request, params: { projectId: string; threadId: string; runId: string }) {
  const startIndex = parseStartIndex(request);
  if (startIndex === null) {
    return flatErrorResponse(new ApiError(400, "INVALID_START_INDEX", "Invalid startIndex."));
  }

  const { projectId, threadId, runId } = params;
  let thread;
  try {
    ({ thread } = await loadThread(params));
  } catch (error) {
    if (error instanceof ApiError) return flatErrorResponse(error);
    throw error;
  }

  const requiredTags = [agentProjectTag(projectId), agentThreadTag(threadId)];
  const lookup = await lookupTriggerAgentRun(runId, requiredTags);

  if (lookup.status === "mismatch") {
    await reconcileThreadWithTriggerRun(threadId, runId, null);
    return flatErrorResponse(new ApiError(404, "AGENT_RUN_NOT_FOUND", "Agent run not found."));
  }

  if (lookup.status === "not-found") {
    if (isTriggerRunVisibilityPending(thread, runId)) {
      // A newly created Trigger run can take a moment to become visible to a
      // separate read request. Keep the indexed client attached during that gap.
      return createUIMessageStreamResponse({ stream: emptyUIMessageStream() });
    }
    await reconcileThreadWithTriggerRun(threadId, runId, null);
    return createUIMessageStreamResponse({
      stream: finishedUIMessageStream(),
    });
  }

  try {
    return createUIMessageStreamResponse({
      stream: await readAgentUIMessageStream(
        runId,
        startIndex,
        request.signal,
        async (terminalRun) => {
          await reconcileThreadWithTriggerRun(threadId, runId, terminalRun);
        },
      ),
    });
  } catch (error) {
    if (!isTriggerNotFoundError(error)) {
      throw error;
    }

    const latestLookup = await lookupTriggerAgentRun(runId, requiredTags);

    if (latestLookup.status === "found" && !latestLookup.run.isCompleted) {
      return createUIMessageStreamResponse({
        stream: emptyUIMessageStream(),
      });
    }

    if (latestLookup.status === "not-found" && isTriggerRunVisibilityPending(thread, runId)) {
      return createUIMessageStreamResponse({ stream: emptyUIMessageStream() });
    }

    await reconcileThreadWithTriggerRun(
      threadId,
      runId,
      latestLookup.status === "found" ? latestLookup.run : null,
    );

    if (latestLookup.status === "mismatch") {
      return flatErrorResponse(new ApiError(404, "AGENT_RUN_NOT_FOUND", "Agent run not found."));
    }

    return createUIMessageStreamResponse({
      stream: finishedUIMessageStream(),
    });
  }
}

export const Route = createFileRoute("/api/project/$projectId/thread/$threadId/agent/$runId/stream")({
  server: {
    handlers: { GET: ({ request, params }) => GET(request, params) },
  },
});
