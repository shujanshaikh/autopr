import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { catalogModel, isAgentProvider, type ModelCatalog } from "@autopr/backend/convex/lib/agentModels";
import type { AgentProvider } from "@autopr/backend/convex/lib/projectSettings";
import { modelCatalog, ModelCatalogUnavailable } from "@autopr/runner/model-catalog";
import { providerModel } from "@autopr/runner/models";
import { generateText } from "ai";
import { Context, Effect, Layer, Option, Schema } from "effect";

import { Accounts } from "./accounts";
import { Store } from "./store";

export class NoText extends Schema.TaggedError<NoText>()("NoText", { message: Schema.String }) {}

const GENERATION_TIMEOUT = "2 minutes";

const isCatalog = (value: unknown): value is ModelCatalog =>
  typeof value === "object" && value !== null && "anthropic" in value && "openai" in value;

const makeModels = Effect.gen(function* () {
  const accounts = yield* Accounts;
  const store = yield* Store;
  const file = join(store.dataDir, "models.json");
  let saved = "";

  const keep = (catalog: ModelCatalog) => Effect.tryPromise(async () => {
    const text = JSON.stringify(catalog);
    if (text === saved) return;
    await writeFile(file, text);
    saved = text;
  }).pipe(Effect.ignore);

  const kept = Effect.tryPromise(async () => JSON.parse(await readFile(file, "utf8")) as unknown).pipe(
    Effect.filterOrFail(isCatalog),
    Effect.option,
  );

  const catalog = modelCatalog.pipe(
    Effect.tap(keep),
    Effect.catch((error: ModelCatalogUnavailable) => Effect.flatMap(kept, Option.match({
      onNone: () => Effect.fail(error),
      onSome: (old) => Effect.succeed(old),
    }))),
  );

  const write = Effect.fn("writeLocalText")(function* ({ threadId, prompt }: { threadId: string; prompt: string }) {
    const { agentProvider } = yield* store.thread(threadId);
    const available = accounts.providers();
    const provider = agentProvider && available.includes(agentProvider) ? agentProvider : available[0];
    if (!provider) return yield* new NoText({ message: "No model key is set for this computer." });
    const models = yield* catalog;
    const model = catalogModel(models, provider, models[provider].utilityModel);
    if (!model) return yield* new NoText({ message: "No model is available." });
    const { model: languageModel, providerOptions } = providerModel({ provider, model: model.id }, yield* accounts.key(provider), "utility");
    const { text } = yield* Effect.tryPromise((signal) =>
      generateText({ model: languageModel, prompt, abortSignal: signal, ...(providerOptions ? { providerOptions } : {}) })).pipe(
      Effect.timeout(GENERATION_TIMEOUT),
    );
    return text.trim() || (yield* new NoText({ message: "The model returned no text." }));
  });

  const status = Effect.map(Effect.option(catalog), (models) => ({ keys: accounts.hints(), catalog: Option.getOrUndefined(models) }));

  const choose = Effect.fnUntraced(function* (requested: { provider?: unknown; model?: unknown }) {
    const chosen = Option.liftPredicate(requested.provider, isAgentProvider);
    const provider: AgentProvider = Option.getOrElse(chosen, () => accounts.providers()[0] ?? "anthropic");
    if (typeof requested.model === "string" && requested.model) return { provider, model: requested.model };
    const { defaultModel } = (yield* catalog)[provider];
    if (!defaultModel) return yield* new NoText({ message: "Pick a model, then send again." });
    return { provider, model: defaultModel };
  });

  return { catalog, write, status, choose };
});

export class Models extends Context.Service<Models, Effect.Success<typeof makeModels>>()("@autopr/local/Models") {
  static readonly layer = Layer.effect(Models, makeModels);
}
