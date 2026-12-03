import { createFileRoute } from "@tanstack/react-router";
import { Effect, Option } from "effect";

import { NO_STORE_HEADERS, runRoute } from "#/lib/api-route-server";
import { harnessCatalog } from "#/lib/harness-catalog-server";
import { harnessKeyHints, readHarnessKeys } from "#/lib/harness-keys-server";
import { WorkOSSession } from "#/lib/workos-session";

const harnessStatus = Effect.gen(function* () {
  const auth = yield* WorkOSSession.use((session) => session.requireAuth);
  const [keys, catalog] = yield* Effect.all([
    readHarnessKeys(auth.user.id),
    Effect.option(harnessCatalog.pipe(Effect.tapError((error) => Effect.logWarning("Could not load the model catalog", error)))),
  ], { concurrency: "unbounded" });
  return Response.json({ keys: harnessKeyHints(keys), catalog: Option.getOrNull(catalog) }, { headers: NO_STORE_HEADERS });
});

export const Route = createFileRoute("/api/harness/status")({
  server: {
    handlers: {
      GET: ({ request }) => runRoute(request, harnessStatus, {
        status: 500,
        code: "HARNESS_STATUS_FAILED",
        message: "Could not load your agent keys.",
      }),
    },
  },
});
