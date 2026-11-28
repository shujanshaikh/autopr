import { v, type Infer } from "convex/values";

import { agentProviderValidator, reasoningEffortValidator, type AgentProvider, type ProjectSettings } from "./projectSettings";

export const AGENT_METRIC_ROLES = ["planner", "builder", "subAgent"] as const;

export type AgentMetricRole = (typeof AGENT_METRIC_ROLES)[number];

export const agentMetricRoleValidator = v.union(...AGENT_METRIC_ROLES.map((role) => v.literal(role)));

export const agentRunMetricValidator = v.object({
  role: agentMetricRoleValidator,
  provider: agentProviderValidator,
  modelId: v.string(),
  reasoningEffort: v.optional(reasoningEffortValidator),
  durationMs: v.number(),
  modelCalls: v.number(),
  inputTokens: v.number(),
  outputTokens: v.number(),
  fileReads: v.number(),
  fileEdits: v.number(),
  toolErrors: v.number(),
  ciFix: v.optional(v.object({ pullRequestNumber: v.number(), headSha: v.string(), startedAt: v.number() })),
});

export type AgentRunMetric = Infer<typeof agentRunMetricValidator>;

export const MIN_SCORECARD_SAMPLES = 5;
export const MIN_FIX_LOOP_SAMPLES = 2;
export const MAX_CONVERGING_FIX_TURNS = 3;

export type ScorecardRow = AgentRunMetric & { threadId: string };

export type ThreadCiOutcome = "green" | "not_green";

export const pullRequestCiOutcomeValidator = v.object({
  number: v.number(),
  headSha: v.string(),
  green: v.boolean(),
  observedAt: v.number(),
});

export function completedCiOutcome(
  number: number,
  checks: { headSha: string; total: number; failed: number; pending: number; truncated: boolean },
  observedAt: number,
): Infer<typeof pullRequestCiOutcomeValidator> | undefined {
  if (checks.total === 0 || checks.pending > 0 || checks.truncated) return undefined;
  return { number, headSha: checks.headSha, green: checks.failed === 0, observedAt };
}

export interface ModelScore {
  provider: AgentProvider;
  modelId: string;
  samples: number;
  medianDurationMs: number;
  tokensPerCall: number;
  readsPerEdit?: number;
  toolErrorsPerCall: number;
  fixLoops: number;
  convergedFixLoops: number;
  eligible: boolean;
  score?: number;
}

export interface RoleScorecard {
  role: AgentMetricRole;
  models: ModelScore[];
  recommended?: { provider: AgentProvider; modelId: string };
}

type ScoreComponent = "latency" | "tokens" | "readsPerEdit" | "errors" | "convergence";

const WEIGHTS: Record<AgentMetricRole, Partial<Record<ScoreComponent, number>>> = {
  planner: { latency: 0.5, tokens: 0.3, errors: 0.2 },
  builder: { latency: 0.2, tokens: 0.2, readsPerEdit: 0.15, errors: 0.1, convergence: 0.35 },
  subAgent: { latency: 0.4, tokens: 0.3, readsPerEdit: 0.1, errors: 0.2 },
};

function median(values: readonly number[]) {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle] ?? 0;
  return sorted.length % 2 === 1 ? upper : ((sorted[middle - 1] ?? upper) + upper) / 2;
}

const total = (rows: readonly ScorecardRow[], pick: (row: ScorecardRow) => number) =>
  rows.reduce((sum, row) => sum + pick(row), 0);

type FixLoop = { modelKeys: Set<string>; turns: number };

function fixLoopsByThread(rows: readonly ScorecardRow[]) {
  const loops = new Map<string, FixLoop>();
  for (const row of rows) {
    if (!row.ciFix) continue;
    const loop = loops.get(row.threadId) ?? { modelKeys: new Set<string>(), turns: 0 };
    loop.modelKeys.add(modelKey(row));
    loop.turns += 1;
    loops.set(row.threadId, loop);
  }
  return loops;
}

const modelKey = (row: Pick<ScorecardRow, "provider" | "modelId">) => `${row.provider}:${row.modelId}`;

function summarize(
  first: ScorecardRow,
  rows: readonly ScorecardRow[],
  fixLoops: ReadonlyMap<string, FixLoop>,
  outcomes: ReadonlyMap<string, ThreadCiOutcome>,
): ModelScore {
  const calls = Math.max(1, total(rows, (row) => row.modelCalls));
  const edits = total(rows, (row) => row.fileEdits);
  const key = modelKey(first);
  const loops = [...fixLoops].filter(([threadId, loop]) =>
    outcomes.has(threadId) && loop.modelKeys.size === 1 && loop.modelKeys.has(key));
  return {
    provider: first.provider,
    modelId: first.modelId,
    samples: rows.length,
    medianDurationMs: median(rows.map((row) => row.durationMs)),
    tokensPerCall: total(rows, (row) => row.inputTokens + row.outputTokens) / calls,
    ...(edits > 0 ? { readsPerEdit: total(rows, (row) => row.fileReads) / edits } : {}),
    toolErrorsPerCall: total(rows, (row) => row.toolErrors) / calls,
    fixLoops: loops.length,
    convergedFixLoops: loops.filter(([threadId, loop]) =>
      outcomes.get(threadId) === "green" && loop.turns <= MAX_CONVERGING_FIX_TURNS).length,
    eligible: rows.length >= MIN_SCORECARD_SAMPLES,
  };
}

function relativeToBest(value: number | undefined, best: number | undefined) {
  if (value === undefined || best === undefined) return undefined;
  return value <= 0 ? 1 : best / value;
}

function bestOf(models: readonly ModelScore[], pick: (model: ModelScore) => number | undefined) {
  const values = models.flatMap((model) => {
    const value = pick(model);
    return value === undefined ? [] : [value];
  });
  return values.length > 0 ? Math.min(...values) : undefined;
}

function weightedScore(role: AgentMetricRole, components: Record<ScoreComponent, number | undefined>) {
  let weighted = 0;
  let weights = 0;
  for (const [name, weight] of Object.entries(WEIGHTS[role])) {
    const value = components[name as ScoreComponent];
    if (value === undefined || weight === undefined) continue;
    weighted += value * weight;
    weights += weight;
  }
  return weights > 0 ? weighted / weights : undefined;
}

export function scoreRole(
  role: AgentMetricRole,
  rows: readonly ScorecardRow[],
  outcomes: ReadonlyMap<string, ThreadCiOutcome>,
): RoleScorecard {
  const roleRows = rows.filter((row) => row.role === role);
  const fixLoops = fixLoopsByThread(roleRows);
  const byModel = new Map<string, { first: ScorecardRow; rows: ScorecardRow[] }>();
  for (const row of roleRows) {
    const key = modelKey(row);
    const group = byModel.get(key);
    if (group) group.rows.push(row);
    else byModel.set(key, { first: row, rows: [row] });
  }
  const models = [...byModel.values()].map((group) => summarize(group.first, group.rows, fixLoops, outcomes));
  const eligible = models.filter((model) => model.eligible);
  const best = {
    latency: bestOf(eligible, (model) => model.medianDurationMs),
    tokens: bestOf(eligible, (model) => model.tokensPerCall),
    readsPerEdit: bestOf(eligible, (model) => model.readsPerEdit),
    errors: bestOf(eligible, (model) => model.toolErrorsPerCall),
  };
  for (const model of eligible) {
    model.score = weightedScore(role, {
      latency: relativeToBest(model.medianDurationMs, best.latency),
      tokens: relativeToBest(model.tokensPerCall, best.tokens),
      readsPerEdit: relativeToBest(model.readsPerEdit, best.readsPerEdit),
      errors: relativeToBest(model.toolErrorsPerCall, best.errors),
      convergence: model.fixLoops >= MIN_FIX_LOOP_SAMPLES ? model.convergedFixLoops / model.fixLoops : undefined,
    });
  }
  models.sort((left, right) => (right.score ?? -1) - (left.score ?? -1) || right.samples - left.samples);
  const top = models.find((model) => model.score !== undefined);
  return {
    role,
    models,
    ...(top ? { recommended: { provider: top.provider, modelId: top.modelId } } : {}),
  };
}

export function defaultBuildingModel(
  settings: Pick<ProjectSettings, "model" | "autoModel"> | undefined,
  recommended: RoleScorecard["recommended"],
): ProjectSettings["model"] {
  return (settings?.autoModel ? recommended : undefined) ?? settings?.model;
}
