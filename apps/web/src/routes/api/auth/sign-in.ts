import { createFileRoute } from "@tanstack/react-router";
import { getSignInUrl } from "@workos/authkit-tanstack-react-start";
import { Effect } from "effect";

import { runRoute } from "#/lib/api-route-server";
import { getSafeRedirectUrl } from "#/lib/safe-redirect";
import { WorkOSError } from "#/lib/workos-client";

/** Sends the browser to AuthKit, returning to a same-origin `returnTo` afterwards. */
const signIn = Effect.fn("signIn")(function* (request: Request) {
  const returnTo = getSafeRedirectUrl(new URL(request.url).searchParams.get("returnTo"));
  const signInUrl = yield* Effect.tryPromise({
    try: () => getSignInUrl({ data: returnTo }),
    catch: (cause) => WorkOSError.fromCause(cause),
  });
  return new Response(null, { status: 307, headers: { Location: signInUrl } });
});

export const Route = createFileRoute("/api/auth/sign-in")({
  server: {
    handlers: { GET: ({ request }) => runRoute(request, signIn(request)) },
  },
});
