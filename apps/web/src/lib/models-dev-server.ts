import "@tanstack/react-start/server-only";

import type { CatalogModel, ModelCatalog, ProviderModels } from "@autopr/backend/convex/lib/agentModels";
import { MODEL_PROVIDERS, type ModelProvider } from "@autopr/backend/convex/lib/modelProviders";
import { AGENT_PROVIDERS, isReasoningEffort, MAX_MODEL_ID_LENGTH, type AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { Clock, Effect, Option, Schema } from "effect";

const MODELS_DEV_URL = "https://models.dev/api.json";
const MODELS_DEV_TTL_MS = 60 * 60_000;
const MIN_CONTEXT_TOKENS = 32_000;

const LABS = ["anthropic", "openai", "google", "xai", "deepseek", "moonshotai", "zhipuai", "alibaba", "minimax", "mistral", "meta"];
const LAB_ALIASES: Readonly<Record<string, string>> = {
  "x-ai": "xai",
  spacexai: "xai",
  "z-ai": "zhipuai",
  zai: "zhipuai",
  "zai-org": "zhipuai",
  qwen: "alibaba",
  mistralai: "mistral",
  minimaxai: "minimax",
  "deepseek-ai": "deepseek",
  "meta-llama": "meta",
  "meta-models": "meta",
};

type Models = Readonly<Record<string, unknown>>;
type ModelsDev = Partial<Record<AgentProvider, { readonly models?: Models }>>;

export class ModelsDevUnavailable extends Schema.TaggedError<ModelsDevUnavailable>()("ModelsDevUnavailable", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return "Could not load the model list from models.dev.";
  }
}

let cached: { listed: ModelsDev; fetchedAt: number } | undefined;

const readModelsDev = Effect.tryPromise({
  try: async (signal) => {
    const response = await fetch(MODELS_DEV_URL, { signal, headers: { accept: "application/json" } });
    if (!response.ok) throw new Error(`models.dev answered ${response.status}.`);
    const listed = await response.json() as Readonly<Record<string, { readonly models?: Models }>>;
    return Object.fromEntries(AGENT_PROVIDERS.map((provider) => [provider, listed[MODEL_PROVIDERS[provider].modelsDev?.id ?? provider]])) as ModelsDev;
  },
  catch: (cause) => new ModelsDevUnavailable({ cause }),
}).pipe(Effect.timeout("10 seconds"), Effect.catchTag("TimeoutError", (cause) => Effect.fail(new ModelsDevUnavailable({ cause }))));

const loadModelsDev = Effect.gen(function* () {
  const now = yield* Clock.currentTimeMillis;
  if (cached && now - cached.fetchedAt < MODELS_DEV_TTL_MS) return cached.listed;
  const stale = cached?.listed;
  const listed = yield* readModelsDev.pipe(
    Effect.catch((error) => stale
      ? Effect.as(Effect.logWarning("Could not refresh the models.dev list; using the last one", error), stale)
      : Effect.fail(error)),
  );
  if (listed !== stale) cached = { listed, fetchedAt: now };
  return listed;
});

export const modelsDevEntry = (provider: AgentProvider, modelId: string) =>
  Effect.map(loadModelsDev, (listed) => listed[provider]?.models?.[modelId]);

export type ModelApi = "chat" | "responses" | "anthropic" | "google";

const SDK_APIS: Readonly<Record<string, ModelApi>> = { "@ai-sdk/openai": "responses", "@ai-sdk/anthropic": "anthropic", "@ai-sdk/google": "google" };

const decodeProvider = Schema.decodeUnknownOption(Schema.Struct({ provider: Schema.Struct({
  npm: Schema.optionalKey(Schema.String),
  shape: Schema.optionalKey(Schema.String),
}) }));

function listedApi(entry: unknown): ModelApi | undefined {
  const { npm = "", shape } = Option.getOrUndefined(decodeProvider(entry))?.provider ?? {};
  if (shape === "responses") return "responses";
  return shape === "completions" || npm === "@ai-sdk/openai-compatible" ? "chat" : SDK_APIS[npm];
}

export const modelApi = (provider: AgentProvider, modelId: string): Effect.Effect<ModelApi | undefined, ModelsDevUnavailable> => {
  const { defaultApi } = MODEL_PROVIDERS[provider];
  return defaultApi ? Effect.map(modelsDevEntry(provider, modelId), (entry) => listedApi(entry) ?? defaultApi) : Effect.succeed(undefined);
};

const ListedModel = Schema.Struct({
  id: Schema.String,
  name: Schema.optionalKey(Schema.String),
  canonical_model_id: Schema.optionalKey(Schema.String),
  tool_call: Schema.Literal(true),
  status: Schema.optionalKey(Schema.String),
  release_date: Schema.optionalKey(Schema.String),
  modalities: Schema.Struct({ output: Schema.Array(Schema.String) }),
  limit: Schema.Struct({ context: Schema.Finite }),
  reasoning_options: Schema.optionalKey(Schema.Array(Schema.Struct({
    type: Schema.String,
    values: Schema.optionalKey(Schema.Array(Schema.NullOr(Schema.String))),
  }))),
});
type ListedModel = typeof ListedModel.Type;

const decodeModel = Schema.decodeUnknownOption(ListedModel);

const runsThreads = (model: ListedModel) =>
  model.status !== "deprecated"
  && model.modalities.output.includes("text")
  && model.limit.context >= MIN_CONTEXT_TOKENS
  && model.id.length <= MAX_MODEL_ID_LENGTH
  && !model.id.startsWith("~");

function labOf({ canonical_model_id: canonical, id }: ListedModel) {
  const named = [canonical, id].find((name) => name?.includes("/"))?.split("/", 1)[0]?.toLowerCase() ?? "";
  return LAB_ALIASES[named] ?? named;
}

function newestOfEachLabFirst(models: readonly ListedModel[]) {
  const seen = new Map<string, number>();
  const labRank = (lab: string) => LABS.includes(lab) ? LABS.indexOf(lab) : LABS.length;
  return [...models]
    .sort((left, right) => (right.release_date ?? "").localeCompare(left.release_date ?? ""))
    .map((model) => {
      const lab = labOf(model);
      const age = seen.get(lab) ?? 0;
      seen.set(lab, age + 1);
      return { model, age, rank: labRank(lab) };
    })
    .sort((left, right) => left.age - right.age || left.rank - right.rank)
    .map(({ model }) => model);
}

function catalogEntry({ id, name, reasoning_options: options = [] }: ListedModel): CatalogModel {
  const efforts = options.flatMap((option) => option.type === "effort" ? option.values ?? [] : []);
  return { id, label: name?.trim() || id, reasoningEfforts: efforts.filter(isReasoningEffort) };
}

export function parseModelsDev(source: NonNullable<ModelProvider["modelsDev"]>, listed: Models | undefined): ProviderModels {
  const usable = Object.values(listed ?? {}).flatMap((value) => Option.toArray(decodeModel(value))).filter((model) => runsThreads(model) && !source.skip?.test(model.id));
  const models = newestOfEachLabFirst(usable).map(catalogEntry);
  const offered = (id: string | undefined) => models.some((model) => model.id === id) ? id : undefined;
  return {
    defaultModel: offered(source.defaultModel) ?? models[0]?.id,
    utilityModel: offered(source.utilityModel),
    models,
  };
}

export const modelsDevCatalog = (providers: readonly AgentProvider[]) =>
  Effect.map(loadModelsDev, (listed): ModelCatalog => Object.fromEntries(providers.flatMap((provider) => {
    const source = MODEL_PROVIDERS[provider].modelsDev;
    return source ? [[provider, parseModelsDev(source, listed[provider]?.models)]] : [];
  })));
