import { Layer, ManagedRuntime } from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";

import { type ActionRunner, makeActionRunner } from "./action";
import { BoatOAuth } from "./boatOAuth";
import { R2Storage } from "./r2";

const DefaultActionLayer = Layer.mergeAll(R2Storage.layer, BoatOAuth.layer).pipe(Layer.provideMerge(FetchHttpClient.layer));

const runtime = ManagedRuntime.make(DefaultActionLayer);

export const runDefaultAction: ActionRunner<R2Storage | BoatOAuth | HttpClient.HttpClient> = makeActionRunner(runtime);
