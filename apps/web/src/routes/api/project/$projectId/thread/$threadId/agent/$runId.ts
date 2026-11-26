import { createFileRoute } from "@tanstack/react-router";
import { api } from "@autopr/backend/convex/_generated/api";
import { runs } from "@trigger.dev/sdk";
import { z } from "zod";

import { ApiError, flatErrorResponse, loadThread } from "#/lib/api-route-server";
import { convexAction } from "#/lib/convex-server";
import { sanitizeStoppedAssistantParts } from "#/lib/chat-messages";
import {
  isTriggerNotFoundError,
  lookupTriggerAgentRun,
  reconcileThreadWithTriggerRun,
} from "#/lib/trigger-agent-run-server";
import { agentProjectTag, agentThreadTag } from "#/lib/trigger-agent-contract";

const cancelRunRequestSchema = z.object({
  assistantMessage: z
    .object({
      id: z.string(),
      parts: z.array(z.any()),
      metadata: z.any().optional(),
    })
    .optional(),
});

/** Stops a run and saves the assistant parts the client had streamed before it stopped. */
async function POST(req: Request, params: { projectId: string; threadId: string; runId: string }) {
  const parsed = cancelRunRequestSchema.safeParse(await req.json().catch(() => ({})));

  if (!parsed.success) {
    return flatErrorResponse(new ApiError(400, "INVALID_CANCEL_REQUEST", "Invalid cancel request."));
  }

  const { projectId, threadId, runId } = params;
  try {
    await loadThread(params);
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
    await reconcileThreadWithTriggerRun(threadId, runId, null);
    return Response.json({ ok: true, alreadyCompleted: true });
  }

  if (lookup.run.isCompleted) {
    await reconcileThreadWithTriggerRun(threadId, runId, lookup.run);
    return Response.json({ ok: true, alreadyCompleted: true });
  }

  try {
    await runs.cancel(runId);
  } catch (error) {
    if (!isTriggerNotFoundError(error)) {
      throw error;
    }
  }

  const latestLookup = await lookupTriggerAgentRun(runId, requiredTags);
  const latestRun = latestLookup.status === "found" ? latestLookup.run : null;
  const { assistantMessage } = parsed.data;

  try {
    if (latestRun?.isCancelled && assistantMessage && assistantMessage.parts.length > 0) {
      const parts = sanitizeStoppedAssistantParts(assistantMessage.parts);

      await convexAction(api.messages.patchAssistant, {
        threadId,
        assistantMessageId: assistantMessage.id,
        parts,
        metadata: assistantMessage.metadata,
      });
    }
  } finally {
    await reconcileThreadWithTriggerRun(threadId, runId, latestRun);
  }

  return Response.json({
    ok: true,
    alreadyCompleted: Boolean(latestRun?.isCompleted && !latestRun.isCancelled),
  });
}

export const Route = createFileRoute("/api/project/$projectId/thread/$threadId/agent/$runId")({
  server: {
    handlers: { POST: ({ request, params }) => POST(request, params) },
  },
});
