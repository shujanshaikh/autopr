import { Layer } from "effect";
import { FetchHttpClient } from "effect/http";

import { WorkOSClient } from "#/lib/workos-client";

export const ServiceClientsLayer = WorkOSClient.layer.pipe(Layer.provideMerge(FetchHttpClient.layer));

export const appMemoMap = Layer.makeMemoMapUnsafe();
