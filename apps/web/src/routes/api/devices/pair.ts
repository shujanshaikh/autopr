import { api } from "@autopr/backend/convex/_generated/api";
import { createFileRoute } from "@tanstack/react-router";
import { fetchMutation } from "convex/nextjs";
import { Effect, Schema } from "effect";
import { HttpServerRequest } from "effect/http";

import { ApiError, decodeBody, NO_STORE_HEADERS, runRoute } from "#/lib/api-route-server";
import { convexErrorMessage } from "#/lib/convex-error";
import { DockServer } from "#/lib/dock-relay-server";
import { WorkOSSession } from "#/lib/workos-session";

const invalid = new ApiError({ status: 400, code: "INVALID_PAIRING_REQUEST", message: "Send a pairing code and a device name." });
const failed = { status: 500, code: "PAIRING_FAILED", message: "Could not pair the device. Try again." };

const approve = Effect.gen(function* () {
  const { headers } = yield* HttpServerRequest.HttpServerRequest;
  if (!headers["content-type"]?.startsWith("application/json")) return yield* invalid;
  const { user } = yield* WorkOSSession.use((session) => session.requireBrowserAuth);
  const { code, name } = yield* decodeBody(Schema.Struct({ code: Schema.NonEmptyString, name: Schema.NonEmptyString }), invalid);
  yield* DockServer.use(({ call }) => call((options) =>
    fetchMutation(api.devices.approvePairing, { authorId: user.id, accountLabel: user.email, code, name }, options)));
  return Response.json({ success: true }, { headers: NO_STORE_HEADERS });
}).pipe(Effect.mapError((error) => error._tag === "DockRelayError"
  ? new ApiError(error.code
    ? { status: 409, code: error.code, message: convexErrorMessage(error.cause, failed.message) }
    : failed)
  : error));

export const Route = createFileRoute("/api/devices/pair")({
  server: {
    handlers: {
      POST: ({ request }) => runRoute(request, approve, failed),
    },
  },
});
