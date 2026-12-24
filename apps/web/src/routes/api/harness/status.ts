import { createFileRoute } from "@tanstack/react-router";
import { parseModelCatalog } from "@autopr/backend/convex/lib/agentModels";
import { Effect, Option } from "effect";

import { NO_STORE_HEADERS, runRoute } from "#/lib/api-route-server";
import { chatGPTClient, chatGPTModels, deviceLoginEnabled } from "#/lib/chatgpt-server";
import { modelCatalog } from "#/lib/harness-catalog-server";
import { activeChatGPT, harnessKeyHints, providersWithKeys, readHarnessKeys } from "#/lib/harness-keys-server";
import { WorkOSSession } from "#/lib/workos-session";

const harnessStatus = Effect.gen(function* () {
  const auth = yield* WorkOSSession.use((session) => session.requireAuth);
  const keys = yield* readHarnessKeys(auth.user.id);
  const catalog = yield* Effect.option(modelCatalog(providersWithKeys(keys), keys.details).pipe(
    Effect.tapError((error) => Effect.logWarning("Could not load the model catalog", error)),
  ));
  const base = Option.getOrNull(catalog);
  const active = activeChatGPT(keys);
  const plan = active ? Option.getOrUndefined(yield* Effect.option(chatGPTModels(auth.user.id, active.id))) : undefined;
  const chatgpt = active
    ? active.limitReached ? "limited" : plan ? "connected" : "unavailable"
    : keys.chatgpt ? "standby" : chatGPTClient() || deviceLoginEnabled() ? "available" : undefined;
  return Response.json({
    keys: harnessKeyHints(keys),
    chatgpt,
    chatgptDevice: keys.chatgpt ? Boolean(keys.chatgpt.codexAccountId) : deviceLoginEnabled(),
    catalog: active ? { ...(base ?? parseModelCatalog(undefined)), openai: plan ?? { models: [] } } : base,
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
