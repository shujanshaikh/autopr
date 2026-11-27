import { Layer, ManagedRuntime } from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";

import { type ActionRunner, makeActionRunner } from "./action";
import { R2Storage } from "./r2";

/**
 * Services for actions in Convex's default runtime, which cannot load
 * Node-only modules. `"use node"` actions use `nodeRuntime` instead.
 */
const DefaultActionLayer = Layer.mergeAll(R2Storage.layer, FetchHttpClient.layer);

const runtime = ManagedRuntime.make(DefaultActionLayer);

/** Runs a default-runtime action's program; see `makeActionRunner`. */
export const runDefaultAction: ActionRunner<R2Storage | HttpClient.HttpClient> = makeActionRunner(runtime);
