import { createFileRoute } from "@tanstack/react-router";
import { Effect, Option } from "effect";

import { NO_STORE_HEADERS, runRoute } from "#/lib/api-route-server";
import { chatGPTClient, chatGPTModels } from "#/lib/chatgpt-server";
import { modelCatalog } from "#/lib/harness-catalog-server";
import { harnessKeyHints, readHarnessKeys } from "#/lib/harness-keys-server";
import { WorkOSSession } from "#/lib/workos-session";

const harnessStatus = Effect.gen(function* () {
  const auth = yield* WorkOSSession.use((session) => session.requireAuth);
  const [keys, catalog] = yield* Effect.all([
    readHarnessKeys(auth.user.id),
    Effect.option(modelCatalog.pipe(Effect.tapError((error) => Effect.logWarning("Could not load the model catalog", error)))),
  ], { concurrency: "unbounded" });
  const base = Option.getOrNull(catalog);
  const plan = keys.chatgpt
    ? Option.getOrUndefined(yield* Effect.option(chatGPTModels(auth.user.id, keys.chatgpt.id)))
    : undefined;
  return Response.json({
    keys: harnessKeyHints(keys),
    chatgpt: keys.chatgpt ? (plan ? "connected" : "unavailable") : chatGPTClient() ? "available" : undefined,
    catalog: keys.chatgpt ? { anthropic: base?.anthropic ?? { models: [] }, openai: plan ?? { models: [] } } : base,
  }, { headers: NO_STORE_HEADERS });
});

export const Route = createFileRoute("/api/harness/status")({
  server: {
    handlers: {
      GET: ({ request }) => runRoute(request, harnessStatus, {
        status: 500,
        code: "HARNESS_STATUS_FAILED",
        message: "Could not load your model providers.",
      }),
    },
  },
});
