import "@tanstack/react-start/server-only";

import { parseModelCatalog, type ModelCatalog, type ProviderModels } from "@autopr/backend/convex/lib/agentModels";
import { MODEL_PROVIDERS } from "@autopr/backend/convex/lib/modelProviders";
import { MAX_MODEL_ID_LENGTH, type AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { Clock, Effect, Result, Schema } from "effect";

import type { HarnessKeys } from "#/lib/harness-keys-server";
import { modelsDevCatalog } from "#/lib/models-dev-server";

const PROVIDER_MODELS_URL = "https://boat.dev/api/provider-models";
const CATALOG_TTL_MS = 10 * 60_000;

export class ModelCatalogUnavailable extends Schema.TaggedError<ModelCatalogUnavailable>()("ModelCatalogUnavailable", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return "Could not load the model catalog.";
  }
}

let cached: { catalog: ModelCatalog; fetchedAt: number } | undefined;

const curatedCatalog = Effect.gen(function* () {
  const now = yield* Clock.currentTimeMillis;
  if (cached && now - cached.fetchedAt < CATALOG_TTL_MS) return cached.catalog;
  const catalog = yield* Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(PROVIDER_MODELS_URL, { signal, headers: { accept: "application/json" } });
      if (!response.ok) throw new Error(`The model catalog answered ${response.status}.`);
      return parseModelCatalog(await response.json());
    },
    catch: (cause) => new ModelCatalogUnavailable({ cause }),
  }).pipe(Effect.timeout("10 seconds"), Effect.catchTag("TimeoutError", (cause) => Effect.fail(new ModelCatalogUnavailable({ cause }))));
  cached = { catalog, fetchedAt: now };
  return catalog;
});

function typedModels(typed: string): ProviderModels {
  const ids = [...new Set(typed.split(",").map((id) => id.trim()))].filter((id) => id && id.length <= MAX_MODEL_ID_LENGTH);
  return { defaultModel: ids[0], models: ids.map((id) => ({ id, label: id, reasoningEfforts: [] })) };
}

export const modelCatalog = Effect.fn("modelCatalog")(function* (providers: readonly AgentProvider[], details: HarnessKeys["details"]) {
  const typed: ModelCatalog = Object.fromEntries(providers.flatMap((provider) =>
    MODEL_PROVIDERS[provider].fields?.models ? [[provider, typedModels(details?.[provider]?.models ?? "")]] : []));
  const listed = providers.filter((provider) => MODEL_PROVIDERS[provider].modelsDev);
  const sources: Effect.Effect<ModelCatalog, Effect.Error<typeof curatedCatalog> | Effect.Error<ReturnType<typeof modelsDevCatalog>>>[] = [
    ...(listed.length + Object.keys(typed).length < providers.length ? [curatedCatalog] : []),
    ...(listed.length > 0 ? [modelsDevCatalog(listed)] : []),
  ];
  const loaded = yield* Effect.all(sources.map((source) => Effect.result(source)), { concurrency: "unbounded" });
  const failures = loaded.filter(Result.isFailure).map(({ failure }) => failure);
  if (failures[0] && failures.length === loaded.length && Object.keys(typed).length === 0) return yield* failures[0];
  for (const failure of failures) yield* Effect.logWarning("Some models are missing from the list", failure);
  return Object.assign(parseModelCatalog(undefined), typed, ...loaded.filter(Result.isSuccess).map(({ success }) => success)) as ModelCatalog;
});
