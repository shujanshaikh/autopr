import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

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

const failingHead = { pullRequestNumber: 7, headSha: "failing", startedAt: 1_500 };

const owner = { authorId: "owner", projectId: "project-1", threadId: "thread-1" };

const checks = (failed: number, pending = 0, headSha = "abc") => ({
  headSha, total: 3, passed: 3 - failed - pending, failed, pending, neutral: 0, truncated: false, failedNames: [],
});

function context(turns = 6, thread: Record<string, unknown> = { pullRequestNumber: 7 }) {
  const { db, rows } = fakeDb({
    projects: [{ projectId: "project-1", authorId: "owner" }],
    threads: [{ ...owner, ...thread }],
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
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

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
    for (let index = 0; index < 5; index += 1) await persist(index, [metric(index < 2 ? { ciFix: failingHead } : {})]);
    await persist(5, [metric({ role: "planner", modelId: "grok-4.3", provider: "xai" })]);
    vi.setSystemTime(2_000);
    await recordCi(ctx, { projectId: "project-1", number: 7, checks: checks(0) });

    const result = await load(ctx, {}) as { planner: RoleScorecard; builder: RoleScorecard };
    expect(result.builder.recommended).toEqual({ provider: "openai-codex", modelId: "gpt-5.5" });
    expect(result.builder.models[0]).toMatchObject({ samples: 5, fixLoops: 1, convergedFixLoops: 1, readsPerEdit: 2 });
    expect(result.planner.recommended).toBeUndefined();
    expect(result.planner.models[0]).toMatchObject({ modelId: "grok-4.3", samples: 1, eligible: false });
  });

  it("keeps the GitHub-verified CI result when git status refreshes, stale or empty", async () => {
    const { ctx, rows } = context();
    const status = (pullRequest?: object) => ({
      isRepo: true, detachedHead: false, baseBranch: "main", hasWorkingTreeChanges: false, changedFiles: [],
      changedFilesTruncated: false, hasRemote: true, hasUpstream: true, remoteStatus: "available" as const,
      aheadCount: 0, behindCount: 0, aheadOfBaseCount: 0, diverged: false, kind: "synchronized" as const, checkedAt: 1,
      ...(pullRequest ? { pullRequest } : {}),
    });
    const pullRequest = (state: "open" | "merged", prChecks?: object) => ({
      number: 7, title: "t", url: "u", state, draft: false, headSha: "abc", ...(prChecks ? { checks: prChecks } : {}),
    });
    await recordCi(ctx, { projectId: "project-1", number: 7, checks: checks(0) });
    await updateStatus(ctx, { threadId: "thread-1", status: status(pullRequest("open", checks(1))) });
    expect(rows("threads")[0]?.pullRequestCiOutcome).toMatchObject({ number: 7, green: true });
    await updateStatus(ctx, { threadId: "thread-1", status: status(pullRequest("merged")) });
    expect(rows("threads")[0]?.pullRequestCiOutcome).toMatchObject({ number: 7, green: true });
  });

  it("gives no convergence credit for a green result seen before the fix turn", async () => {
    const { ctx, persist } = context();
    await recordCi(ctx, { projectId: "project-1", number: 7, checks: checks(0) });
    vi.setSystemTime(2_000);
    for (let index = 0; index < 5; index += 1) await persist(index, [metric({ ciFix: failingHead })]);
    const result = await load(ctx, {}) as { builder: RoleScorecard };
    expect(result.builder.models[0]).toMatchObject({ fixLoops: 0, convergedFixLoops: 0 });
  });

  it("credits a fix whose new head went green before the turn was persisted", async () => {
    const { ctx, persist } = context();
    vi.setSystemTime(2_000);
    await recordCi(ctx, { projectId: "project-1", number: 7, checks: checks(0, 0, "fixed") });
    vi.setSystemTime(3_000);
    for (let index = 0; index < 5; index += 1) await persist(index, [metric(index < 2 ? { ciFix: failingHead } : {})]);
    const result = await load(ctx, {}) as { builder: RoleScorecard };
    expect(result.builder.models[0]).toMatchObject({ fixLoops: 1, convergedFixLoops: 1 });
  });

  it("finds the PR through git status", async () => {
    const { ctx, rows } = context(6, { gitStatus: { pullRequest: { number: 7, headSha: "new" } } });
    await recordCi(ctx, { projectId: "project-1", number: 7, checks: checks(1, 0, "new") });
    expect(rows("threads")[0]?.pullRequestCiOutcome).toMatchObject({ number: 7, headSha: "new", green: false });
  });

  it("credits only a later result for the same PR on a new head", async () => {
    const { ctx, persist } = context();
    for (let index = 0; index < 5; index += 1) await persist(index, [metric(index < 3 ? { ciFix: failingHead } : {})]);
    vi.setSystemTime(2_000);
    await recordCi(ctx, { projectId: "project-1", number: 7, checks: checks(0, 0, "failing") });
    const sameHead = await load(ctx, {}) as { builder: RoleScorecard };
    expect(sameHead.builder.models[0]).toMatchObject({ fixLoops: 0 });
    await recordCi(ctx, { projectId: "project-1", number: 7, checks: checks(0, 0, "fixed") });
    const fixed = await load(ctx, {}) as { builder: RoleScorecard };
    expect(fixed.builder.models[0]).toMatchObject({ fixLoops: 1, convergedFixLoops: 1 });
  });
});
