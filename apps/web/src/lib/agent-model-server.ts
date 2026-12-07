import "@tanstack/react-start/server-only";

import { anthropicModelCapabilities, createAnthropic, type AnthropicLanguageModelOptions } from "@ai-sdk/anthropic";
import { createOpenAI, type OpenAILanguageModelResponsesOptions } from "@ai-sdk/openai";
import type { HarnessModel, ReasoningLevel } from "@autopr/agent";
import { catalogModel } from "@autopr/backend/convex/lib/agentModels";
import type { AgentProvider, ReasoningEffort } from "@autopr/backend/convex/lib/projectSettings";
import type { Tool } from "ai";
import { Effect, Option } from "effect";

import { modelCatalog } from "#/lib/harness-catalog-server";
import { providersWithKeys, readHarnessKeys, requireHarnessKey } from "#/lib/harness-keys-server";

export interface ModelSelection {
  readonly provider: AgentProvider;
  readonly model: string;
  readonly reasoningEffort?: ReasoningEffort | undefined;
  readonly cacheKey?: string | undefined;
}

type ModelUse = "agent" | "utility";
type ProviderOptions = NonNullable<HarnessModel["providerOptions"]>;

const forProvider = (options: object) => options as ProviderOptions[string];

const COMPACT_ABOVE_INPUT_TOKENS = 200_000;
const CLEAR_ABOVE_INPUT_TOKENS = 120_000;

const COMPACTION_INSTRUCTIONS = [
  "Summarize this coding session so the work can continue without the earlier messages.",
  "Keep the user's request and every constraint they gave, the decisions made and why, each file created or changed and what changed in it, the commands whose results still matter with their exact error text, what is verified and what is not, and the next steps in order.",
  "Leave out file contents and command output that can be read again from the machine.",
].join(" ");

const BINDS_THINKING_TO_HISTORY = /^claude-(?:(?:fable|mythos)-5-[1-9]|(?:opus|sonnet|haiku)-5-5)/;
const RETRIES_DECLINED_TURNS = /^claude-(?:fable-5(?:-[12])?|opus-5(?:-5)?|sonnet-5-5)$/;
const EDITS_WITH_PATCHES = /^gpt-(?:5\.[4-9]|[6-9])(?!.*(?:chat|codex))/;

function anthropicOptions(model: string, requested: ReasoningEffort | undefined): AnthropicLanguageModelOptions {
  const effort = requested === "none" ? "low" : requested;
  const id = model.replace(/-\d{8}$/, "");
  const known = anthropicModelCapabilities(id)?.endpoints.messages.capabilities;
  const adaptive = known ? known.reasoning.adaptive : true;
  const compacts = known ? known.compaction === true : true;
  return {
    cacheControl: { type: "ephemeral" },
    ...(adaptive
      ? {
          thinking: {
            type: "adaptive",
            display: "summarized",
            ...(BINDS_THINKING_TO_HISTORY.test(id) ? { blockBinding: { prefixMismatchBehavior: "drop_block" } } : {}),
          },
        }
      : {}),
    ...(adaptive && effort ? { effort } : {}),
    contextManagement: {
      edits: [
        compacts
          ? { type: "compact_20260112", trigger: { type: "input_tokens", value: COMPACT_ABOVE_INPUT_TOKENS }, instructions: COMPACTION_INSTRUCTIONS }
          : {
              type: "clear_tool_uses_20250919",
              trigger: { type: "input_tokens", value: CLEAR_ABOVE_INPUT_TOKENS },
              keep: { type: "tool_uses", value: 12 },
              clearAtLeast: { type: "input_tokens", value: 20_000 },
            },
      ],
    },
    ...(RETRIES_DECLINED_TURNS.test(id) ? { fallbacks: "default" } : {}),
  };
}

function anthropicModel(selection: ModelSelection, apiKey: string, use: ModelUse): HarnessModel {
  const model = createAnthropic({ apiKey })(selection.model);
  const effort = selection.reasoningEffort;
  if (use === "utility") {
    return { model, ...(effort ? { reasoning: effort } : {}), providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } } };
  }
  const options = anthropicOptions(selection.model, effort);
  return {
    model,
    family: "claude",
    ...(effort && !options.effort ? { reasoning: effort } : {}),
    providerOptions: { anthropic: forProvider(options) },
    instructionOptions: { anthropic: { cacheControl: { type: "ephemeral", ttl: "1h" } } },
    withEffort: (level: ReasoningLevel) => anthropicModel({ ...selection, reasoningEffort: level === "none" ? "low" : level }, apiKey, use),
  };
}

function openaiModel(selection: ModelSelection, apiKey: string, use: ModelUse): HarnessModel {
  const provider = createOpenAI({ apiKey });
  const model = provider(selection.model);
  const reasoning = selection.reasoningEffort ? { reasoning: selection.reasoningEffort } : {};
  if (use === "utility") return { model, ...reasoning, providerOptions: { openai: { store: false } } };
  const options: OpenAILanguageModelResponsesOptions = {
    store: false,
    contextManagement: [{ type: "compaction", compactThreshold: COMPACT_ABOVE_INPUT_TOKENS }],
    ...(selection.cacheKey ? { promptCacheKey: selection.cacheKey } : {}),
  };
  return {
    model,
    family: "gpt",
    ...reasoning,
    providerOptions: { openai: forProvider(options) },
    ...(EDITS_WITH_PATCHES.test(selection.model)
      ? { patchTool: (apply) => provider.tools.applyPatch({ execute: ({ operation }) => apply(operation) }) as unknown as Tool }
      : {}),
    withEffort: (level: ReasoningLevel) => openaiModel({ ...selection, reasoningEffort: level === "none" ? "low" : level }, apiKey, use),
  };
}

export function providerModel(selection: ModelSelection, apiKey: string, use: ModelUse = "agent"): HarnessModel {
  return selection.provider === "anthropic" ? anthropicModel(selection, apiKey, use) : openaiModel(selection, apiKey, use);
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
  return model && key ? Option.some(providerModel({ provider, model: model.id }, key, "utility")) : Option.none<HarnessModel>();
});
