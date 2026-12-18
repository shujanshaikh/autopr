import { createFileRoute } from "@tanstack/react-router";
import { Effect, Schema } from "effect";

import { ApiError, decodeBody, NO_STORE_HEADERS, runRoute } from "#/lib/api-route-server";
import { disconnectChatGPT, finishChatGPT, startChatGPT } from "#/lib/chatgpt-server";
import { selectOpenAISource } from "#/lib/harness-keys-server";
import { WorkOSSession } from "#/lib/workos-session";

const redirect = (location: string) => new Response(null, {
  status: 303,
  headers: { ...NO_STORE_HEADERS, Location: location, "Referrer-Policy": "no-referrer" },
});

const settings = "/dashboard?settings=models";
const auth = WorkOSSession.use((session) => session.requireAuth);

export const Route = createFileRoute("/api/harness/chatgpt")({
  server: {
    handlers: {
      POST: ({ request }) => runRoute(request, Effect.gen(function* () {
        const url = new URL(request.url);
        return redirect(yield* startChatGPT(yield* auth, url.origin, url.searchParams.get("account")));
      }).pipe(Effect.catch(() => Effect.succeed(redirect(`${settings}&chatgpt=failed`))))),
      GET: ({ request }) => runRoute(request, auth.pipe(
        Effect.flatMap((user) => finishChatGPT(user, new URL(request.url))),
        Effect.map((result) => redirect(result === "connected" ? settings : `${settings}&chatgpt=${result}`)),
        Effect.catch(() => Effect.succeed(redirect(`${settings}&chatgpt=failed`))),
      )),
      PATCH: ({ request }) => runRoute(request, Effect.gen(function* () {
        const { user } = yield* auth;
        const { source } = yield* decodeBody(Schema.Struct({ source: Schema.Literals(["key", "chatgpt"]) }),
          new ApiError({ status: 400, code: "INVALID_SOURCE", message: "Choose an OpenAI billing source." }));
        yield* selectOpenAISource(user.id, source);
        return Response.json({ source }, { headers: NO_STORE_HEADERS });
      })),
      DELETE: ({ request }) => runRoute(request, auth.pipe(
        Effect.flatMap((user) => disconnectChatGPT(user.user.id)),
        Effect.map((revoked) => Response.json({ revoked }, { headers: NO_STORE_HEADERS })),
      )),
    },
  },
});
