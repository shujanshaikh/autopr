import { createFileRoute } from "@tanstack/react-router";
import { Effect, Schema } from "effect";
import { HttpServerRequest } from "effect/http";

import { orApiError, runRoute } from "#/lib/api-route-server";
import { pollAuthenticatedGrokDeviceAuthorization } from "#/lib/grok-auth-server";

const PollRequest = Schema.Struct({ flowId: Schema.NonEmptyString });

const poll = Effect.gen(function* () {
  const body = yield* HttpServerRequest.schemaBodyJson(PollRequest).pipe(Effect.option);
  if (body._tag === "None") return Response.json({ error: "Missing Grok authorization flow." }, { status: 400 });
  const result = yield* pollAuthenticatedGrokDeviceAuthorization(body.value.flowId).pipe(orApiError({
    status: 500,
    code: "GROK_AUTHORIZATION_FAILED",
    message: "Could not check Grok authorization.",
  }));
  return Response.json(result);
});

export const Route = createFileRoute("/api/grok/device/poll")({
  server: { handlers: { POST: ({ request }) => runRoute(request, poll) } },
});
