import { v } from "convex/values";

import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { isAgentProvider, isReasoningEffort, type ProjectSettings } from "./lib/projectSettings";

const TABLES = ["threads", "projects", "agentRunMetrics", "userSettings"] as const;
type Table = (typeof TABLES)[number];
type Change<T extends Table> = Partial<Doc<T>> | "delete" | undefined;

const PAGE_SIZE = 25;
const PAGE_BYTES = 6 * 1_024 * 1_024;

const VENDOR_HARNESS_FIELDS = {
  harnessEnvHash: undefined,
  mcpTokenHash: undefined,
  conversationId: undefined,
  conversationKey: undefined,
  harnessPrompt: undefined,
} satisfies Partial<Doc<"threads">>;

type ModelSetting = ProjectSettings["model"];

function currentModel(model: ModelSetting): ModelSetting {
  if (!model || !isAgentProvider(model.provider)) return undefined;
  if (model.reasoningEffort === undefined || isReasoningEffort(model.reasoningEffort)) return model;
  return { provider: model.provider, modelId: model.modelId };
}

function currentSettings(settings: ProjectSettings | undefined) {
  if (!settings) return undefined;
  const { model, planningModel, ...rest } = settings;
  const kept = { model: currentModel(model), planningModel: currentModel(planningModel) };
  if (kept.model === model && kept.planningModel === planningModel) return undefined;
  return { ...rest, ...(kept.model ? { model: kept.model } : {}), ...(kept.planningModel ? { planningModel: kept.planningModel } : {}) };
}

function threadChange(thread: Doc<"threads">): Change<"threads"> {
  const settings = currentSettings(thread.agentSettings);
  const change: Partial<Doc<"threads">> = {
    ...(Object.keys(VENDOR_HARNESS_FIELDS).some((field) => thread[field as keyof typeof VENDOR_HARNESS_FIELDS] !== undefined) ? VENDOR_HARNESS_FIELDS : {}),
    ...(thread.agentProvider !== undefined && !isAgentProvider(thread.agentProvider)
      ? { agentProvider: undefined, agentModel: undefined, agentReasoningEffort: undefined }
      : thread.agentReasoningEffort !== undefined && !isReasoningEffort(thread.agentReasoningEffort)
        ? { agentReasoningEffort: undefined }
        : {}),
    ...(settings ? { agentSettings: settings } : {}),
  };
  return Object.keys(change).length > 0 ? change : undefined;
}

function projectChange(project: Doc<"projects">): Change<"projects"> {
  const settings = currentSettings(project.agentSettings);
  return settings ? { agentSettings: settings } : undefined;
}

function metricChange(metric: Doc<"agentRunMetrics">): Change<"agentRunMetrics"> {
  if (!isAgentProvider(metric.provider)) return "delete";
  return metric.reasoningEffort !== undefined && !isReasoningEffort(metric.reasoningEffort) ? { reasoningEffort: undefined } : undefined;
}

function userSettingsChange(settings: Doc<"userSettings">): Change<"userSettings"> {
  const saved = settings.favoriteModelKeys ?? [];
  const kept = saved.filter((key) => isAgentProvider(key.slice(0, Math.max(0, key.indexOf(":")))));
  return kept.length === saved.length ? undefined : { favoriteModelKeys: kept };
}

async function sweep<T extends Table>(ctx: MutationCtx, table: T, cursor: string | null, changeOf: (row: Doc<T>) => Change<T>) {
  const { page, isDone, continueCursor } = await ctx.db.query(table).paginate({ cursor, numItems: PAGE_SIZE, maximumBytesRead: PAGE_BYTES });
  for (const row of page as Doc<T>[]) {
    const change = changeOf(row);
    if (change === "delete") await ctx.db.delete(row._id);
    else if (change) await ctx.db.patch(row._id, change as never);
  }
  return isDone ? undefined : continueCursor;
}

const SWEEPS: { [T in Table]: (ctx: MutationCtx, cursor: string | null) => Promise<string | undefined> } = {
  threads: (ctx, cursor) => sweep(ctx, "threads", cursor, threadChange),
  projects: (ctx, cursor) => sweep(ctx, "projects", cursor, projectChange),
  agentRunMetrics: (ctx, cursor) => sweep(ctx, "agentRunMetrics", cursor, metricChange),
  userSettings: (ctx, cursor) => sweep(ctx, "userSettings", cursor, userSettingsChange),
};

export const dropVendorHarnessState = internalMutation({
  args: { table: v.optional(v.union(...TABLES.map((table) => v.literal(table)))), cursor: v.optional(v.string()) },
  returns: v.null(),
  handler: async (ctx, args) => {
    const table = args.table ?? TABLES[0];
    const cursor = await SWEEPS[table](ctx, args.cursor ?? null);
    const next = cursor ? { table, cursor } : { table: TABLES[TABLES.indexOf(table) + 1] };
    if (next.table) await ctx.scheduler.runAfter(0, internal.migrations.dropVendorHarnessState, next);
    return null;
  },
});
