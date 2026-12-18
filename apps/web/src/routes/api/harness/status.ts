import { createFileRoute } from "@tanstack/react-router";
import { Effect, Option } from "effect";

import { NO_STORE_HEADERS, runRoute } from "#/lib/api-route-server";
import { chatGPTClient, chatGPTModels, matchesChatGPTClient } from "#/lib/chatgpt-server";
import { modelCatalog } from "#/lib/harness-catalog-server";
import { activeChatGPT, harnessKeyHints, readHarnessKeys } from "#/lib/harness-keys-server";
import { WorkOSSession } from "#/lib/workos-session";

const harnessStatus = Effect.fnUntraced(function* (origin: string) {
  const auth = yield* WorkOSSession.use((session) => session.requireAuth);
  const [keys, catalog] = yield* Effect.all([
    readHarnessKeys(auth.user.id),
    Effect.option(modelCatalog.pipe(Effect.tapError((error) => Effect.logWarning("Could not load the model catalog", error)))),
  ], { concurrency: "unbounded" });
  const base = Option.getOrNull(catalog);
  const client = chatGPTClient(origin);
  const active = activeChatGPT(keys);
  const canConnect = Boolean(client && (!keys.chatgpt || matchesChatGPTClient(keys.chatgpt, client)));
  const accounts = keys.chatgptAccounts?.filter((account) => account.local === !client?.clientId).map(({ email, clientId }) => ({
    clientId, label: `${email ?? "ChatGPT"} · ${clientId.slice(-8)}`,
  }));
  const plan = active ? Option.getOrUndefined(yield* Effect.option(chatGPTModels(auth.user.id, active.id))) : undefined;
  const chatgpt = active
    ? active.limitReached ? "limited" : plan ? "connected" : "unavailable"
    : keys.chatgpt ? "standby" : canConnect ? "available" : undefined;
  return Response.json({
    keys: harnessKeyHints(keys),
    chatgpt,
    chatgptLogin: canConnect,
    chatgptAccount: accounts?.find((entry) => entry.clientId === keys.chatgpt?.clientId)?.label,
    chatgptAccounts: canConnect && !keys.chatgpt && !client?.clientId ? accounts : undefined,
    catalog: active ? { anthropic: base?.anthropic ?? { models: [] }, openai: plan ?? { models: [] } } : base,
  }, { headers: NO_STORE_HEADERS });
});

export const Route = createFileRoute("/api/harness/status")({
  server: {
    handlers: {
      GET: ({ request }) => runRoute(request, harnessStatus(new URL(request.url).origin), {
        status: 500,
        code: "HARNESS_STATUS_FAILED",
        message: "Could not load your model providers.",
      }),
    },
  },
});
