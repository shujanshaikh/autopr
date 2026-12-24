import { createFileRoute } from "@tanstack/react-router";
import { AGENT_PROVIDERS } from "@autopr/backend/convex/lib/projectSettings";
import { Effect, Schema } from "effect";

import { ApiError, decodeBody, NO_STORE_HEADERS, runRoute } from "#/lib/api-route-server";
import { harnessKeyHints, readHarnessKeys, removeHarnessKey, saveHarnessKey } from "#/lib/harness-keys-server";
import { WorkOSSession } from "#/lib/workos-session";

const KeyName = Schema.Literals(AGENT_PROVIDERS);
const invalid = new ApiError({ status: 400, code: "INVALID_HARNESS_KEY_REQUEST", message: "Send a key name and value." });

const respondWithKeys = (userId: string) =>
  Effect.map(readHarnessKeys(userId), (keys) => Response.json({ keys: harnessKeyHints(keys) }, { headers: NO_STORE_HEADERS }));

const saveKey = Effect.gen(function* () {
  const auth = yield* WorkOSSession.use((session) => session.requireAuth);
  const body = yield* decodeBody(Schema.Struct({ name: KeyName, key: Schema.String, details: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) }), invalid);
  yield* saveHarnessKey(auth.user.id, body.name, body.key, body.details);
  return yield* respondWithKeys(auth.user.id);
});

const removeKey = Effect.gen(function* () {
  const auth = yield* WorkOSSession.use((session) => session.requireAuth);
  const body = yield* decodeBody(Schema.Struct({ name: KeyName }), invalid);
  yield* removeHarnessKey(auth.user.id, body.name);
  return yield* respondWithKeys(auth.user.id);
});

export const Route = createFileRoute("/api/harness/keys")({
  server: {
    handlers: {
      PUT: ({ request }) => runRoute(request, saveKey, {
        status: 500,
        code: "HARNESS_KEY_SAVE_FAILED",
        message: "Could not save the key.",
      }),
      DELETE: ({ request }) => runRoute(request, removeKey, {
        status: 500,
        code: "HARNESS_KEY_REMOVE_FAILED",
        message: "Could not remove the key.",
      }),
    },
  },
});
