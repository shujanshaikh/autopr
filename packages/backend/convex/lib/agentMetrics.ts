import { Clock, Effect } from "effect";

import type { Doc } from "../_generated/dataModel";
import { findOwnedThreads } from "./auth";
import { dbRead, dbWrite } from "./functions";
import { scoreRole, type AgentMetricRole, type AgentRunMetric, type ThreadCiOutcome } from "./modelScorecard";

export const SCORECARD_WINDOW = 200;

export const recordAgentRunMetrics = Effect.fnUntraced(function* (
  thread: Doc<"threads">,
  assistantMessageId: string,
  metrics: readonly AgentRunMetric[],
) {
  if (metrics.length === 0) return;
  const existing = yield* dbRead((db) => db.query("agentRunMetrics")
    .withIndex("by_assistant_message", (q) => q.eq("assistantMessageId", assistantMessageId))
    .first());
  if (existing) return;
  const createdAt = yield* Clock.currentTimeMillis;
  for (const metric of metrics) {
    yield* dbWrite((db) => db.insert("agentRunMetrics", {
      ...metric,
      userId: thread.authorId,
      projectId: thread.projectId,
      threadId: thread.threadId,
      assistantMessageId,
      createdAt,
    }));
  }
});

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

export const loadRoleScorecard = Effect.fnUntraced(function* (userId: string, role: AgentMetricRole) {
  const rows = yield* dbRead((db) => db.query("agentRunMetrics")
    .withIndex("by_user_role_created", (q) => q.eq("userId", userId).eq("role", role))
    .order("desc")
    .take(SCORECARD_WINDOW));
  const lastFixes = new Map<string, LastFix>();
  for (const row of rows) {
    const previous = lastFixes.get(row.threadId);
    if (row.ciFix && (!previous || row.createdAt > previous.createdAt)) {
      lastFixes.set(row.threadId, { createdAt: row.createdAt, ...row.ciFix });
    }
  }
  const entries = Array.from(lastFixes.entries());
  const threads = yield* findOwnedThreads(entries.map(([threadId]) => threadId), userId);
  const outcomes = new Map<string, ThreadCiOutcome>();
  for (const [index, [threadId, lastFix]] of entries.entries()) {
    const outcome = ciOutcome(threads[index] ?? null, lastFix);
    if (outcome) outcomes.set(threadId, outcome);
  }
  return scoreRole(role, rows, outcomes);
});
