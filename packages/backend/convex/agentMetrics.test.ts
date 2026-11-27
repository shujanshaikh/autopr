import { describe, expect, it } from "vite-plus/test";

import { scorecards } from "./agentMetrics";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import type { AgentRunMetric, RoleScorecard } from "./lib/modelScorecard";
import { patchAssistantInternal } from "./messages";

const load = handlerOf(scorecards);
const patch = handlerOf(patchAssistantInternal);

const metric = (overrides: Partial<AgentRunMetric> = {}): AgentRunMetric => ({
  role: "builder",
  provider: "openai-codex",
  modelId: "gpt-5.5",
  durationMs: 20_000,
  modelCalls: 8,
  inputTokens: 8_000,
  outputTokens: 800,
  fileReads: 6,
  fileEdits: 3,
  toolErrors: 1,
  ...overrides,
});

const owner = { authorId: "owner", projectId: "project-1", threadId: "thread-1" };

function context(checks?: { total: number; failed: number; pending: number }, turns = 6) {
  const { db, rows } = fakeDb({
    projects: [{ projectId: "project-1", authorId: "owner" }],
    threads: [{ ...owner, ...(checks ? { gitStatus: { pullRequest: { checks } } } : {}) }],
    messages: Array.from({ length: turns }, (_, index) => ({
      ...owner, messageId: `assistant-${index}`, role: "assistant", agentPersistenceTokenHash: `grant-${index}`,
    })),
  });
  const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner" }) } };
  const persist = (index: number, metrics?: AgentRunMetric[], grant = true) => patch(ctx, {
    authorId: "owner",
    threadId: "thread-1",
    assistantMessageId: `assistant-${index}`,
    parts: [],
    ...(grant ? { agentPersistenceTokenHash: `grant-${index}` } : {}),
    ...(metrics ? { metrics } : {}),
  });
  return { ctx, rows, persist };
}

describe("agent run metrics", () => {
  it("records one row per role run from the agent grant, once per assistant message", async () => {
    const { rows, persist } = context();
    const metrics = [metric(), metric({ role: "planner", fileEdits: 0 })];
    await persist(0, metrics);
    await persist(0, metrics);
    await persist(1, metrics, false);
    expect(rows("agentRunMetrics")).toHaveLength(2);
    expect(rows("agentRunMetrics")[0]).toMatchObject({ userId: "owner", projectId: "project-1", threadId: "thread-1", assistantMessageId: "assistant-0", role: "builder" });
  });

  it("scores each role from the user's own runs and reads fix-loop outcomes from the thread", async () => {
    const { ctx, persist } = context({ total: 3, failed: 0, pending: 0 });
    for (let index = 0; index < 5; index += 1) await persist(index, [metric({ ciFixTurn: index < 2 })]);
    await persist(5, [metric({ role: "planner", modelId: "grok-4.3", provider: "xai" })]);

    const result = await load(ctx, {}) as { planner: RoleScorecard; builder: RoleScorecard };
    expect(result.builder.recommended).toEqual({ provider: "openai-codex", modelId: "gpt-5.5" });
    expect(result.builder.models[0]).toMatchObject({ samples: 5, fixLoops: 1, convergedFixLoops: 1, readsPerEdit: 2 });
    expect(result.planner.recommended).toBeUndefined();
    expect(result.planner.models[0]).toMatchObject({ modelId: "grok-4.3", samples: 1, eligible: false });
  });
});
