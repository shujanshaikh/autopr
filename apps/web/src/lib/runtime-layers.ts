import { GrokOAuth } from "@autopr/grok/core";
import { Layer } from "effect";
import { FetchHttpClient } from "effect/http";

import { ChatGPTLayer } from "#/lib/codex-auth-runtime-server";
import { GrokAccounts } from "#/lib/grok-auth-runtime-server";
import { WorkOSClient } from "#/lib/workos-client";

export const ModelCredentialsLayer = Layer.mergeAll(
  ChatGPTLayer,
  GrokAccounts.layer.pipe(Layer.provide(GrokOAuth.layer)),
).pipe(
  Layer.provideMerge(WorkOSClient.layer),
  Layer.provideMerge(FetchHttpClient.layer),
);

export const appMemoMap = Layer.makeMemoMapUnsafe();
