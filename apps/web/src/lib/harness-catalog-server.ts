import "@tanstack/react-start/server-only";

import { parseHarnessCatalog, type HarnessCatalog } from "@autopr/backend/convex/lib/agentModels";
import { Clock, Effect, Schema } from "effect";

const PROVIDER_MODELS_URL = "https://boat.dev/api/provider-models";
const CATALOG_TTL_MS = 10 * 60_000;

export class HarnessCatalogUnavailable extends Schema.TaggedError<HarnessCatalogUnavailable>()("HarnessCatalogUnavailable", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return "Could not load the model catalog.";
  }
}

let cached: { catalog: HarnessCatalog; fetchedAt: number } | undefined;

export const harnessCatalog = Effect.gen(function* () {
  const now = yield* Clock.currentTimeMillis;
  if (cached && now - cached.fetchedAt < CATALOG_TTL_MS) return cached.catalog;
  const catalog = yield* Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(PROVIDER_MODELS_URL, { signal, headers: { accept: "application/json" } });
      if (!response.ok) throw new Error(`Boat returned ${response.status} for the model catalog.`);
      return parseHarnessCatalog(await response.json());
    },
    catch: (cause) => new HarnessCatalogUnavailable({ cause }),
  }).pipe(Effect.timeout("10 seconds"), Effect.catchTag("TimeoutError", (cause) => Effect.fail(new HarnessCatalogUnavailable({ cause }))));
  cached = { catalog, fetchedAt: now };
  return catalog;
});
