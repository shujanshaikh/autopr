import type { Doc } from "../_generated/dataModel";
import type { ProjectSettings } from "./projectSettings";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { defaultBuildingModel, scoreRole, type AgentMetricRole, type AgentRunMetric, type ThreadCiOutcome } from "./modelScorecard";

export const SCORECARD_WINDOW = 200;

export async function recordAgentRunMetrics(
  ctx: Pick<MutationCtx, "db">,
  thread: Doc<"threads">,
  assistantMessageId: string,
  metrics: readonly AgentRunMetric[],
) {
  if (metrics.length === 0) return;
  const existing = await ctx.db.query("agentRunMetrics")
    .withIndex("by_assistant_message", (q) => q.eq("assistantMessageId", assistantMessageId))
    .first();
  if (existing) return;
  const createdAt = Date.now();
  for (const metric of metrics) {
    await ctx.db.insert("agentRunMetrics", {
      ...metric,
      userId: thread.authorId,
      projectId: thread.projectId,
      threadId: thread.threadId,
      assistantMessageId,
      createdAt,
    });
  }
}

type LastFix = { createdAt: number; pullRequestNumber: number; headSha: string; startedAt: number };

function ciOutcome(thread: Doc<"threads"> | null, lastFix: LastFix): ThreadCiOutcome | undefined {
  const outcome = thread?.pullRequestCiOutcome;
  if (
    !outcome
    || outcome.observedAt <= lastFix.startedAt
    || outcome.number !== lastFix.pullRequestNumber
    || outcome.headSha === lastFix.headSha
  ) return undefined;
  return outcome.green ? "green" : "not_green";
}

export async function loadRoleScorecard(ctx: Pick<QueryCtx, "db">, userId: string, role: AgentMetricRole) {
  const rows = await ctx.db.query("agentRunMetrics")
    .withIndex("by_user_role_created", (q) => q.eq("userId", userId).eq("role", role))
    .order("desc")
    .take(SCORECARD_WINDOW);
  const lastFixes = new Map<string, LastFix>();
  for (const row of rows) {
    const previous = lastFixes.get(row.threadId);
    if (row.ciFix && (!previous || row.createdAt > previous.createdAt)) {
      lastFixes.set(row.threadId, { createdAt: row.createdAt, ...row.ciFix });
    }
  }
  const entries = Array.from(lastFixes.entries());
  const threads = await Promise.all(
    entries.map(([threadId]) =>
      ctx.db.query("threads").withIndex("by_thread_id", (q) => q.eq("threadId", threadId)).unique(),
    ),
  );
  const outcomes = new Map<string, ThreadCiOutcome>();
  for (const [index, [threadId, lastFix]] of entries.entries()) {
    const thread = threads[index] ?? null;
    const outcome = thread?.authorId === userId ? ciOutcome(thread, lastFix) : undefined;
    if (outcome) outcomes.set(threadId, outcome);
  }
  return scoreRole(role, rows, outcomes);
}

export async function projectBuildingModel(ctx: Pick<QueryCtx, "db">, userId: string, settings: ProjectSettings) {
  if (!settings.autoModel) return settings.model;
  return defaultBuildingModel(settings, (await loadRoleScorecard(ctx, userId, "builder")).recommended);
}
