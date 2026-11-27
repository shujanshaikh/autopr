import { createFileRoute } from "@tanstack/react-router";
import { api } from "@autopr/backend/convex/_generated/api";
import type { UIMessage } from "ai";
import { Effect, Exit, Option, Schema } from "effect";
import { HttpServerRequest } from "effect/http";

import { ApiError, loadThread, runRoute } from "#/lib/api-route-server";
import { sanitizeStoppedAssistantParts } from "#/lib/chat-messages";
import { ConvexServer } from "#/lib/convex-server";
import { lookupTriggerAgentRun, reconcileThreadWithTriggerRun, TriggerRuns } from "#/lib/trigger-agent-run-server";

const CancelRunRequest = Schema.Struct({
  assistantMessage: Schema.optional(Schema.Struct({
    id: Schema.String,
    parts: Schema.Array(Schema.Unknown),
    metadata: Schema.optional(Schema.Unknown),
  })),
});

/** Stops a run and saves the assistant parts the client had streamed before it stopped. */
const cancelRun = Effect.fn("cancelAgentRun")(function* (params: { projectId: string; threadId: string; runId: string }) {
  // A missing or unreadable body cancels without saving parts.
  const body = yield* HttpServerRequest.HttpServerRequest.use((request) => request.json).pipe(Effect.orElseSucceed(() => ({})));
  const parsed = Schema.decodeUnknownOption(CancelRunRequest)(body);
  if (Option.isNone(parsed)) return yield* new ApiError({ status: 400, code: "INVALID_CANCEL_REQUEST", message: "Invalid cancel request." });

  const { threadId, runId } = params;
  yield* loadThread(params);
  const lookup = yield* lookupTriggerAgentRun(runId, params);

  if (lookup.status === "mismatch") {
    yield* reconcileThreadWithTriggerRun(threadId, runId, null);
    return yield* new ApiError({ status: 404, code: "AGENT_RUN_NOT_FOUND", message: "Agent run not found." });
  }
  if (lookup.status === "not-found") {
    yield* reconcileThreadWithTriggerRun(threadId, runId, null);
    return Response.json({ ok: true, alreadyCompleted: true });
  }
  if (lookup.run.isCompleted) {
    yield* reconcileThreadWithTriggerRun(threadId, runId, lookup.run);
    return Response.json({ ok: true, alreadyCompleted: true });
  }

  yield* TriggerRuns.use((runs) => runs.cancel(runId));
  const latestLookup = yield* lookupTriggerAgentRun(runId, params);
  const latestRun = latestLookup.status === "found" ? latestLookup.run : null;
  const { assistantMessage } = parsed.value;

  const saved = yield* Effect.exit(latestRun?.isCancelled && assistantMessage && assistantMessage.parts.length > 0
    ? ConvexServer.use((convex) => convex.action(api.messages.patchAssistant, {
        threadId,
        assistantMessageId: assistantMessage.id,
        // Client-streamed parts: the sanitizer keeps only the parts it recognizes.
        parts: sanitizeStoppedAssistantParts(assistantMessage.parts as UIMessage["parts"]),
        metadata: assistantMessage.metadata,
      }))
    : Effect.void);
  // The thread settles whether or not the parts were saved.
  yield* reconcileThreadWithTriggerRun(threadId, runId, latestRun);
  if (Exit.isFailure(saved)) return yield* Effect.failCause(saved.cause);

  return Response.json({ ok: true, alreadyCompleted: Boolean(latestRun?.isCompleted && !latestRun.isCancelled) });
});

export const Route = createFileRoute("/api/project/$projectId/thread/$threadId/agent/$runId")({
  server: {
    handlers: { POST: ({ request, params }) => runRoute(request, cancelRun(params)) },
  },
});
