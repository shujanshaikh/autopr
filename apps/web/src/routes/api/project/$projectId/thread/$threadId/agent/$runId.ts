import { createFileRoute } from "@tanstack/react-router";
import { interruptHarness } from "@autopr/agent";
import { api } from "@autopr/backend/convex/_generated/api";
import type { Doc } from "@autopr/backend/convex/_generated/dataModel";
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

const NO_RECOVERY = { recover: false };

const interruptHarnessTurn = Effect.fn("interruptHarnessTurn")(function* (
  params: { projectId: string },
  thread: Doc<"threads">,
  runId: string,
) {
  const { conversationId, harnessPrompt } = thread;
  if (!conversationId || harnessPrompt?.runId !== runId) return "untracked" as const;
  const machine = thread.parentThreadId ? (yield* loadThread({ projectId: params.projectId, threadId: thread.parentThreadId })).thread : thread;
  if (!machine.sandboxId) return "untracked" as const;
  return yield* interruptHarness(machine.sandboxId, conversationId).pipe(
    Effect.as("interrupted" as const),
    Effect.catch((error) => error.reason._tag === "SandboxNotFound"
      ? Effect.succeed("untracked" as const)
      : Effect.as(Effect.logWarning("Could not stop the agent in its sandbox", error), "failed" as const)),
  );
});

const cancelRun = Effect.fn("cancelAgentRun")(function* (params: { projectId: string; threadId: string; runId: string }) {
  const body = yield* HttpServerRequest.HttpServerRequest.use((request) => request.json).pipe(Effect.orElseSucceed(() => ({})));
  const parsed = Schema.decodeUnknownOption(CancelRunRequest)(body);
  if (Option.isNone(parsed)) return yield* new ApiError({ status: 400, code: "INVALID_CANCEL_REQUEST", message: "Invalid cancel request." });

  const { threadId, runId } = params;
  const { thread } = yield* loadThread(params);
  const interrupt = yield* interruptHarnessTurn(params, thread, runId);
  const lookup = yield* lookupTriggerAgentRun(runId, params);
  const workerAlive = lookup.status === "found" && !lookup.run.isCompleted;
  if (interrupt === "interrupted" && workerAlive) return Response.json({ ok: true, interrupted: true });
  if (interrupt === "failed" && !workerAlive) {
    return yield* new ApiError({ status: 503, code: "AGENT_STOP_FAILED", message: "Could not stop the agent in its machine. Try again." });
  }

  if (lookup.status === "mismatch") {
    yield* reconcileThreadWithTriggerRun(threadId, runId, null, NO_RECOVERY);
    return yield* new ApiError({ status: 404, code: "AGENT_RUN_NOT_FOUND", message: "Agent run not found." });
  }
  if (lookup.status === "not-found") {
    yield* reconcileThreadWithTriggerRun(threadId, runId, null, NO_RECOVERY);
    return Response.json({ ok: true, alreadyCompleted: true });
  }
  if (lookup.run.isCompleted) {
    yield* reconcileThreadWithTriggerRun(threadId, runId, lookup.run, NO_RECOVERY);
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
        parts: sanitizeStoppedAssistantParts(assistantMessage.parts as UIMessage["parts"]),
        metadata: assistantMessage.metadata,
      }))
    : Effect.void);
  yield* reconcileThreadWithTriggerRun(threadId, runId, latestRun, NO_RECOVERY);
  if (Exit.isFailure(saved)) return yield* Effect.failCause(saved.cause);

  return Response.json({ ok: true, alreadyCompleted: Boolean(latestRun?.isCompleted && !latestRun.isCancelled) });
});

export const Route = createFileRoute("/api/project/$projectId/thread/$threadId/agent/$runId")({
  server: {
    handlers: { POST: ({ request, params }) => runRoute(request, cancelRun(params)) },
  },
});
