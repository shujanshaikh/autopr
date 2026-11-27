import { GrokOAuth } from "@autopr/grok/core";
import { Layer } from "effect";
import { FetchHttpClient } from "effect/http";

import { ChatGPTLayer } from "#/lib/codex-auth-runtime-server";
import { GrokAccounts } from "#/lib/grok-auth-runtime-server";
import { WorkOSClient } from "#/lib/workos-client";

/**
 * Model provider credentials: WorkOS (Vault sessions and run grants), Login
 * with ChatGPT, and SuperGrok, over fetch. Both the web server and the
 * Trigger.dev worker build their runtime from this; it needs no request.
 */
export const ModelCredentialsLayer = Layer.mergeAll(
  ChatGPTLayer,
  GrokAccounts.layer.pipe(Layer.provide(GrokOAuth.layer)),
).pipe(
  Layer.provideMerge(WorkOSClient.layer),
  Layer.provideMerge(FetchHttpClient.layer),
);

/** Shared by every runtime in a process, so each service is built once. */
export const appMemoMap = Layer.makeMemoMapUnsafe();
