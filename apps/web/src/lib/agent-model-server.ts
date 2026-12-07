import "@tanstack/react-start/server-only";

import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAI } from "@ai-sdk/openai";
import type { HarnessModel } from "@autopr/agent";
import { catalogModel } from "@autopr/backend/convex/lib/agentModels";
import type { AgentProvider, ReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";
import { Effect, Option } from "effect";

import { modelCatalog } from "#/lib/harness-catalog-server";
import { providersWithKeys, readHarnessKeys, requireHarnessKey } from "#/lib/harness-keys-server";

export interface ModelSelection {
  readonly provider: AgentProvider;
  readonly model: string;
  readonly reasoningEffort?: ReasoningEffort | undefined;
}

const BINDS_THINKING_TO_HISTORY = /^claude-(?:(?:fable|mythos)-5-[1-9]|(?:opus|sonnet|haiku)-5-5)/;

export function providerModel(selection: ModelSelection, apiKey: string): HarnessModel {
  const reasoning = selection.reasoningEffort ? { reasoning: selection.reasoningEffort } : {};
  if (selection.provider === "anthropic") {
    return {
      model: createAnthropic({ apiKey })(selection.model),
      ...reasoning,
      providerOptions: {
        anthropic: {
          cacheControl: { type: "ephemeral" },
          ...(BINDS_THINKING_TO_HISTORY.test(selection.model)
            ? { thinking: { blockBinding: { prefixMismatchBehavior: "drop_block" as const } } }
            : {}),
        },
      },
    };
  }
  return {
    model: createOpenAI({ apiKey })(selection.model),
    ...reasoning,
    providerOptions: { openai: { store: false } },
  };
}

export const userModel = Effect.fn("userModel")(function* (userId: string, selection: ModelSelection) {
  const key = yield* requireHarnessKey(yield* readHarnessKeys(userId), selection.provider);
  return providerModel(selection, key);
});

export const utilityModel = Effect.fn("utilityModel")(function* (userId: string, preferred: AgentProvider | undefined) {
  const keys = yield* readHarnessKeys(userId);
  const available = providersWithKeys(keys);
  const provider = preferred && available.includes(preferred) ? preferred : available[0];
  if (!provider) return Option.none<HarnessModel>();
  const catalog = yield* modelCatalog;
  const model = catalogModel(catalog, provider, catalog[provider].utilityModel);
  const key = keys[provider];
  return model && key ? Option.some(providerModel({ provider, model: model.id }, key)) : Option.none<HarnessModel>();
});
