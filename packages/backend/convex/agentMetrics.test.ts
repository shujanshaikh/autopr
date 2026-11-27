import { describe, expect, it } from "vite-plus/test";

import { scorecards } from "./agentMetrics";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import type { AgentRunMetric, RoleScorecard } from "./lib/modelScorecard";
import { patchAssistantInternal } from "./messages";
import { recordPullRequestCiOutcome, updateGitStatus } from "./threads";

const load = handlerOf(scorecards);
const patch = handlerOf(patchAssistantInternal);
const recordCi = handlerOf(recordPullRequestCiOutcome);
const updateStatus = handlerOf(updateGitStatus);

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

const checks = (failed: number, pending = 0) => ({
  headSha: "abc", total: 3, passed: 3 - failed - pending, failed, pending, neutral: 0, truncated: false, failedNames: [],
});

function context(turns = 6) {
  const { db, rows } = fakeDb({
    projects: [{ projectId: "project-1", authorId: "owner" }],
    threads: [{ ...owner, pullRequestNumber: 7 }],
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
    const { ctx, persist } = context();
    await recordCi(ctx, { projectId: "project-1", number: 7, checks: checks(0) });
    for (let index = 0; index < 5; index += 1) await persist(index, [metric({ ciFixTurn: index < 2 })]);
    await persist(5, [metric({ role: "planner", modelId: "grok-4.3", provider: "xai" })]);

    const result = await load(ctx, {}) as { planner: RoleScorecard; builder: RoleScorecard };
    expect(result.builder.recommended).toEqual({ provider: "openai-codex", modelId: "gpt-5.5" });
    expect(result.builder.models[0]).toMatchObject({ samples: 5, fixLoops: 1, convergedFixLoops: 1, readsPerEdit: 2 });
    expect(result.planner.recommended).toBeUndefined();
    expect(result.planner.models[0]).toMatchObject({ modelId: "grok-4.3", samples: 1, eligible: false });
  });

  it("keeps the last finished CI result even when later status has no checks", async () => {
    const { ctx, rows } = context();
    const status = (pullRequest?: object) => ({
      isRepo: true, detachedHead: false, baseBranch: "main", hasWorkingTreeChanges: false, changedFiles: [],
      changedFilesTruncated: false, hasRemote: true, hasUpstream: true, remoteStatus: "available" as const,
      aheadCount: 0, behindCount: 0, aheadOfBaseCount: 0, diverged: false, kind: "synchronized" as const, checkedAt: 1,
      ...(pullRequest ? { pullRequest } : {}),
    });
    const pullRequest = (state: "open" | "merged", prChecks?: object) => ({
      number: 7, title: "t", url: "u", state, draft: false, ...(prChecks ? { checks: prChecks } : {}),
    });
    await updateStatus(ctx, { threadId: "thread-1", status: status(pullRequest("open", checks(1))) });
    expect(rows("threads")[0]?.pullRequestCiOutcome).toMatchObject({ number: 7, green: false });
    await updateStatus(ctx, { threadId: "thread-1", status: status(pullRequest("open", checks(0, 1))) });
    expect(rows("threads")[0]?.pullRequestCiOutcome).toMatchObject({ green: false });
    await recordCi(ctx, { projectId: "project-1", number: 7, checks: checks(0) });
    await updateStatus(ctx, { threadId: "thread-1", status: status(pullRequest("merged")) });
    expect(rows("threads")[0]?.pullRequestCiOutcome).toMatchObject({ number: 7, green: true });
  });
});
