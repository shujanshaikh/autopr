import { createFileRoute } from "@tanstack/react-router";
import { Effect } from "effect";

import { NO_STORE_HEADERS, runRoute } from "#/lib/api-route-server";
import { disconnectChatGPT, finishChatGPT, startChatGPT } from "#/lib/chatgpt-server";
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
      POST: ({ request }) => runRoute(request, auth.pipe(
        Effect.flatMap(startChatGPT),
        Effect.map(redirect),
        Effect.catch(() => Effect.succeed(redirect(`${settings}&chatgpt=failed`))),
      )),
      GET: ({ request }) => runRoute(request, auth.pipe(
        Effect.flatMap((user) => finishChatGPT(user, new URL(request.url).searchParams)),
        Effect.as(redirect(settings)),
        Effect.catch(() => Effect.succeed(redirect(`${settings}&chatgpt=failed`))),
      )),
      DELETE: ({ request }) => runRoute(request, auth.pipe(
        Effect.flatMap((user) => disconnectChatGPT(user.user.id)),
        Effect.map((revoked) => Response.json({ revoked }, { headers: NO_STORE_HEADERS })),
      )),
    },
  },
});
