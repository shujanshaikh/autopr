import { createFileRoute } from "@tanstack/react-router";

import { ASSISTANT_MESSAGE_ID_HEADER, TRIGGER_RUN_ID_HEADER } from "@autopr/shared/run-stream";
import type { UIMessage } from "ai";
import { Effect, Option, Schema } from "effect";
import { HttpServerRequest } from "effect/http";

import { startThreadAgentTurn, type ThreadParams } from "#/lib/agent-turn-start-server";
import { ApiError, runRoute } from "#/lib/api-route-server";
import { AgentModelRequest } from "#/lib/trigger-agent-contract";
import {
  handleAgentChatRequest,
  isAgentChatRequest,
  modelCredentialsErrorResponse,
} from "#/lib/trigger-agent-chat-server";

const AgentRequest = Schema.Struct({
  ...AgentModelRequest.fields,
  message: Schema.Struct({
    id: Schema.String,
    role: Schema.Literals(["system", "user", "assistant"]),
    parts: Schema.Array(Schema.Unknown),
    metadata: Schema.optional(Schema.Unknown),
  }),
});

function acceptedAgentRunResponse(runId: string, assistantMessageId?: string) {
  return new Response(null, {
    status: 202,
    headers: {
      [TRIGGER_RUN_ID_HEADER]: runId,
      ...(assistantMessageId ? { [ASSISTANT_MESSAGE_ID_HEADER]: assistantMessageId } : {}),
    },
  });
}

const startAgentRun = Effect.fn("startAgentRun")(function* (request: Request, params: ThreadParams, body: unknown) {
  const decoded = Schema.decodeUnknownOption(AgentRequest)(body);
  if (Option.isNone(decoded)) {
    return yield* new ApiError({ status: 400, code: "INVALID_AGENT_REQUEST", message: "Send the latest UI message." });
  }
  const { message, ...modelRequest } = decoded.value;
  return yield* startThreadAgentTurn(request, params, { ...modelRequest, message: message as UIMessage }).pipe(
    Effect.map(({ runId, assistantMessageId }) => acceptedAgentRunResponse(runId, assistantMessageId)),
    Effect.catchTag("AgentModelUnavailable", (error) => Effect.succeed(modelCredentialsErrorResponse(error.cause))),
  );
});

const start = Effect.fn("agentRoute")(function* (request: Request, params: ThreadParams) {
  const body = yield* HttpServerRequest.HttpServerRequest.use((serverRequest) => serverRequest.json).pipe(
    Effect.orElseSucceed(() => null),
  );
  if (isAgentChatRequest(request, body)) {
    return yield* handleAgentChatRequest({ request, body, projectId: params.projectId, threadId: params.threadId });
  }
  return yield* startAgentRun(request, params, body);
});

export const Route = createFileRoute("/api/project/$projectId/thread/$threadId/agent")({
  server: {
    handlers: { POST: ({ request, params }) => runRoute(request, start(request, params)) },
  },
});
