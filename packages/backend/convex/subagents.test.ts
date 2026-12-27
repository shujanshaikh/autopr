import { fromParentMetadata, MAX_SUBAGENT_REPORT_TURNS, subagentReportMetadata, type SubagentReportEntry } from "@autopr/shared/subagent";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import type { Doc } from "./_generated/dataModel";
import { initialAutopilotState } from "./lib/autopilot";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { withPurgeScheduler } from "./lib/scheduler.test-helper";
import { machineOwnerId } from "./lib/subagent";
import { createTurn } from "./messages";
import { draft, list, pendingReports, place, restoreReports, revise, tree, wakeTargets } from "./subagents";
import {
  beginGitOperation,
  claimThreadMachineDeletionInternal,
  createSideThread,
  markRunFinished,
  markRunFinishedFromAgentInternal,
  markRunStarted,
  markTaskTurnStartedInternal,
  recordAgentRunIssueFromAgentInternal,
  removeInternal,
  type RunFinishedFromAgent,
  stopActiveTurn,
} from "./threads";

const drafted = handlerOf(draft);
const placed = handlerOf(place);
const turn = handlerOf(createTurn);
const started = handlerOf(markRunStarted);
const finished = handlerOf(markRunFinished);
const shipParent = (ctx: unknown) => handlerOf(beginGitOperation)(ctx, {
  threadId: "parent", projectId: "p1", operationId: "ship", action: "commit_push", requireIdle: true,
});

function context() {
  const { db, rows } = fakeDb({
    projects: [{ projectId: "p1", authorId: "owner", repoFullName: "acme/app", defaultBranch: "main" }],
    threads: [{
      threadId: "parent", projectId: "p1", authorId: "owner", title: "Ship search",
      agentProvider: "openai", agentModel: "gpt-6.2-sol", sandboxId: "machine-parent",
      baseBranch: "main", featureBranch: "autopr/ship-search",
    }],
  });
  const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner", org_id: "org-1" }) } };
  const thread = (threadId: string) => rows("threads").find((row) => row.threadId === threadId) as unknown as Doc<"threads">;
  return { ctx, rows, thread };
}

const draftChild = async (ctx: unknown, parentThreadId: string, title = "Write tests") =>
  await drafted(ctx, { parentThreadId, title, prompt: `Please ${title.toLowerCase()}.` }) as { threadId: string; path: string };

const parentReports = async (ctx: unknown) => {
  const { reports } = await handlerOf(pendingReports)(ctx, { threadId: "parent" }) as { reports: Array<SubagentReportEntry & { reportedAt: number }> };
  return reports;
};

const message = (ctx: unknown, threadId: string, id: string, metadata?: unknown) =>
  turn(ctx, {
    projectId: "p1",
    threadId,
    assistantMessageId: `assistant-${id}`,
    userMessage: { messageId: `user-${id}`, parts: [{ type: "text", text: "Go" }], metadata },
  });

const runTurn = async (ctx: unknown, threadId: string, id: string, metadata?: unknown) => {
  await message(ctx, threadId, id, metadata);
  await started(ctx, { threadId, runId: `run-${id}`, assistantMessageId: `assistant-${id}` });
  return await finished(ctx, { threadId, runId: `run-${id}` });
};

const finishChild = async (ctx: unknown, id = "child") => {
  const child = await draftChild(ctx, "parent", id);
  await placed(ctx, { threadId: child.threadId, placement: "shared" });
  await runTurn(ctx, child.threadId, id);
  return child;
};

const placeChild = async (ctx: unknown, parentThreadId: string) => {
  const { threadId } = await draftChild(ctx, parentThreadId);
  await placed(ctx, { threadId, placement: "shared" });
  return threadId;
};

const startAgentTurn = async (ctx: unknown, threadId: string, id: string) => {
  const assistantMessageId = `assistant-${id}`;
  const runId = `run-${id}`;
  const grant = { threadId, assistantMessageId, tokenHash: "hash" };
  await turn(ctx, {
    projectId: "p1", threadId, assistantMessageId, agentPersistenceTokenHash: grant.tokenHash,
    userMessage: { messageId: `user-${id}`, parts: [] },
  });
  await started(ctx, { threadId, assistantMessageId, runId });
  return {
    stop: () => handlerOf(stopActiveTurn)(ctx, { threadId, runId }),
    reconcile: () => finished(ctx, { threadId, runId, cancelledAssistantMessageId: assistantMessageId }),
    targets: () => handlerOf(wakeTargets)(ctx, { threadId, runId }),
    finish: async (outcome?: "succeeded" | "cancelled") =>
      await handlerOf(markRunFinishedFromAgentInternal)(ctx, { ...grant, runId, outcome }) as RunFinishedFromAgent,
    fail: () => handlerOf(recordAgentRunIssueFromAgentInternal)(ctx, { ...grant, issue: { runId, message: "Worker died", occurredAt: Date.now() } }),
  };
};

interface BatchSetup extends Pick<ReturnType<typeof context>, "ctx" | "thread"> {
  children: string[];
  finish: (index: number) => Promise<unknown>;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("subagents", () => {
  it("drafts numbered children that inherit the parent's model and nest at most three levels", async () => {
    const { ctx, thread } = context();
    const first = await draftChild(ctx, "parent");
    const second = await draftChild(ctx, "parent", "Review docs");
    expect([first.path, second.path]).toEqual(["1", "2"]);
    expect(thread(first.threadId)).toMatchObject({
      agentProvider: "openai", agentModel: "gpt-6.2-sol", subagent: { parentThreadId: "parent", path: "1", prompt: "Please write tests." },
    });
    expect(thread(first.threadId).subagent).not.toHaveProperty("startedAt");

    const nested = await draftChild(ctx, first.threadId);
    const deepest = await draftChild(ctx, nested.threadId);
    expect([nested.path, deepest.path]).toEqual(["1.1", "1.1.1"]);
    await expect(draftChild(ctx, deepest.threadId)).rejects.toThrow(/at most 3 levels/);
  });

  it("lists a thread's subagents with Capy-style statuses and keeps them out of reach until started", async () => {
    const { ctx } = context();
    const child = await draftChild(ctx, "parent");
    expect(await handlerOf(list)(ctx, { threadId: "parent" })).toMatchObject([{ threadId: child.threadId, path: "1", status: "draft" }]);
    await expect(message(ctx, child.threadId, "early")).rejects.toThrow(/Start this subagent/);

    await handlerOf(revise)(ctx, { threadId: child.threadId, prompt: "Only test the parser." });
    for (const query of [list, tree]) {
      expect(await handlerOf(query)(ctx, { threadId: "parent" })).toMatchObject([{ status: "draft", prompt: "Only test the parser." }]);
    }
    await placed(ctx, { threadId: child.threadId, placement: "shared" });
    await expect(handlerOf(revise)(ctx, { threadId: child.threadId, prompt: "Too late" })).rejects.toThrow(/already started/);
    await message(ctx, child.threadId, "first");
    for (const query of [list, tree]) {
      expect(await handlerOf(query)(ctx, { threadId: "parent" })).toMatchObject([{ status: "working", prompt: "" }]);
    }
  });

  it("shares the parent's machine or gives the subagent its own branch from the parent's base", async () => {
    const { ctx, thread } = context();
    const reader = await draftChild(ctx, "parent", "Read code");
    const writer = await draftChild(ctx, "parent", "Fix bug");
    await placed(ctx, { threadId: reader.threadId, placement: "shared" });
    await placed(ctx, { threadId: writer.threadId, placement: "fresh" });

    expect(machineOwnerId(thread(reader.threadId))).toBe("parent");
    expect(machineOwnerId(thread(writer.threadId))).toBeUndefined();
    expect(thread(writer.threadId)).toMatchObject({
      baseBranch: "main", featureBranch: expect.stringMatching(/^autopr\//), worktreeStatus: "pending", subagent: { placement: "fresh" },
    });

    const nested = await draftChild(ctx, reader.threadId, "Grep usages");
    await placed(ctx, { threadId: nested.threadId, placement: "shared" });
    expect(machineOwnerId(thread(nested.threadId))).toBe("parent");

    await ctx.db.patch(thread("parent")._id, { baseBranch: "release/4.2" });
    const nestedWriter = await draftChild(ctx, reader.threadId, "Patch usages");
    await placed(ctx, { threadId: nestedWriter.threadId, placement: "fresh" });
    expect(thread(nestedWriter.threadId).baseBranch).toBe("release/4.2");
  });

  it("opens side threads only from a thread that owns its machine", async () => {
    const { ctx } = context();
    const shared = await draftChild(ctx, "parent");
    await placed(ctx, { threadId: shared.threadId, placement: "shared" });
    await expect(handlerOf(createSideThread)(ctx, { parentThreadId: shared.threadId })).rejects.toThrow(/shared subagent/);
    const fresh = await draftChild(ctx, "parent", "Fix the limiter");
    await placed(ctx, { threadId: fresh.threadId, placement: "fresh" });
    expect(await handlerOf(createSideThread)(ctx, { parentThreadId: fresh.threadId })).toEqual(expect.any(String));
  });

  it("keeps idle Git operations off the machine while a shared subagent is queued or running", async () => {
    const { ctx } = context();
    const shared = await draftChild(ctx, "parent");
    const fresh = await draftChild(ctx, "parent");
    await placed(ctx, { threadId: shared.threadId, placement: "shared" });
    await placed(ctx, { threadId: fresh.threadId, placement: "fresh" });
    await message(ctx, fresh.threadId, "independent");
    await message(ctx, shared.threadId, "busy");
    expect(await shipParent(ctx)).toMatchObject({ acquired: false, reason: "busy" });
    await started(ctx, { threadId: shared.threadId, runId: "run-busy", assistantMessageId: "assistant-busy" });
    expect(await shipParent(ctx)).toMatchObject({ acquired: false, reason: "busy" });
    await finished(ctx, { threadId: shared.threadId, runId: "run-busy" });
    expect(await shipParent(ctx)).toMatchObject({ acquired: true });
  });

  it("wakes the parent and revokes the grant when Git blocks a late shared subagent", async () => {
    const { ctx, thread, rows } = context();
    const { threadId } = await draftChild(ctx, "parent");
    await placed(ctx, { threadId, placement: "shared" });
    const grant = { threadId, assistantMessageId: "a1", tokenHash: "token-hash" };
    await turn(ctx, {
      projectId: "p1", threadId, assistantMessageId: grant.assistantMessageId, agentPersistenceTokenHash: grant.tokenHash,
      userMessage: { messageId: "u1", parts: [] },
    });
    await ctx.db.patch(thread(threadId)._id, { run: { status: "queued", assistantMessageId: grant.assistantMessageId, expiresAt: 1 } });
    expect(await shipParent(ctx)).toMatchObject({ acquired: true });
    await handlerOf(markTaskTurnStartedInternal)(ctx, { ...grant, runId: "run-1", sandboxId: "machine-parent" });
    expect(await handlerOf(recordAgentRunIssueFromAgentInternal)(ctx, {
      ...grant, issue: { runId: "run-1", message: "Server error", occurredAt: Date.now() },
    })).toMatchObject({ wake: ["parent"] });
    expect(thread(threadId).lastRun?.issue?.message).toContain("Git");
    expect(rows("messages").find((row) => row.messageId === grant.assistantMessageId)?.agentPersistenceTokenHash).toBeUndefined();
  });

  it("keeps a machine while a shared subagent is working on it", async () => {
    const { ctx } = context();
    const shared = await draftChild(ctx, "parent");
    await placed(ctx, { threadId: shared.threadId, placement: "shared" });
    await message(ctx, shared.threadId, "busy");
    const claim = () => handlerOf(claimThreadMachineDeletionInternal)(ctx, { threadId: "parent", attemptId: "delete-1", sandboxId: "machine-parent" });
    expect(await claim()).toBe(false);
    await started(ctx, { threadId: shared.threadId, runId: "run-busy", assistantMessageId: "assistant-busy" });
    await finished(ctx, { threadId: shared.threadId, runId: "run-busy" });
    expect(await claim()).toBe(true);
  });

  it("stacks a fresh subagent only on a sibling whose branch is on GitHub", async () => {
    const { ctx, thread } = context();
    const base = await draftChild(ctx, "parent", "Add API");
    const next = await draftChild(ctx, "parent", "Add UI");
    await placed(ctx, { threadId: base.threadId, placement: "fresh" });
    await expect(placed(ctx, { threadId: next.threadId, placement: "fresh", stackOnThreadId: base.threadId })).rejects.toThrow(/not on GitHub/);

    await ctx.db.patch(thread(base.threadId)._id, { upstreamBranch: `origin/${String(thread(base.threadId).featureBranch)}` });
    await placed(ctx, { threadId: next.threadId, placement: "fresh", stackOnThreadId: base.threadId });
    expect(thread(next.threadId).baseBranch).toBe(thread(base.threadId).featureBranch);
  });

  it("reports a finished turn to the parent once, and a stopped turn not at all", async () => {
    const { ctx, thread } = context();
    const child = await finishChild(ctx);

    expect(thread(child.threadId).subagent).toMatchObject({ rest: "done", reportAt: expect.any(Number) });
    expect(await handlerOf(wakeTargets)(ctx, { threadId: child.threadId })).toEqual({ authorId: "owner", organizationId: "org-1", threadIds: ["parent"] });
    const pending = await handlerOf(pendingReports)(ctx, { threadId: "parent" }) as { reports: Array<SubagentReportEntry & { reportedAt: number }> };
    expect(pending).toMatchObject({ projectId: "p1", reports: [{ threadId: child.threadId, path: "1", status: "done" }] });

    const reports = pending.reports.map(({ threadId, path, title, status, reportedAt }) => ({ threadId, path, title, status, reportedAt }));
    await message(ctx, "parent", "report", subagentReportMetadata(reports));
    expect(thread(child.threadId).subagent?.reportAt).toBeUndefined();
    expect(thread("parent").subagentReportTurns).toBe(1);
    expect(await handlerOf(pendingReports)(ctx, { threadId: "parent" })).toMatchObject({ reports: [] });

    await handlerOf(restoreReports)(ctx, { threadId: "parent", messageId: "user-report", reports: [{ threadId: child.threadId, reportedAt: reports[0]!.reportedAt }] });
    expect(thread(child.threadId).subagent).toMatchObject({ reportAt: reports[0]!.reportedAt });
    expect(thread("parent").subagentReportTurns).toBe(0);

    await ctx.db.patch(thread(child.threadId)._id, { subagent: { ...thread(child.threadId).subagent!, reportAt: undefined } });
    await message(ctx, child.threadId, "second");
    await started(ctx, { threadId: child.threadId, runId: "run-second", assistantMessageId: "assistant-second" });
    await ctx.db.patch(thread(child.threadId)._id, { run: { ...thread(child.threadId).run!, stopped: true } });
    await finished(ctx, { threadId: child.threadId, runId: "run-second" });
    expect(thread(child.threadId).subagent).toMatchObject({ rest: "idle" });
    expect(thread(child.threadId).subagent?.reportAt).toBeUndefined();
  });

  it("rejects overlapping wakes after the parent finishes without consuming fresh reports", async () => {
    const { ctx, rows, thread } = context();
    await finishChild(ctx);
    const first = await parentReports(ctx);

    const sibling = await finishChild(ctx, "sibling");
    const mixed = await parentReports(ctx);
    await runTurn(ctx, "parent", "first", subagentReportMetadata(first));

    const fresh = await parentReports(ctx);
    expect(fresh).toMatchObject([{ threadId: sibling.threadId }]);
    const superseded = fresh.map((report) => ({ ...report, reportedAt: report.reportedAt - 1 }));
    for (const reports of [first, mixed, superseded]) {
      await expect(message(ctx, "parent", "late", subagentReportMetadata(reports)))
        .rejects.toMatchObject({ data: { code: "SUBAGENT_WAKE_STALE" } });
    }
    expect(rows("messages").filter((row) => row.threadId === "parent")).toHaveLength(2);
    expect(thread("parent").run).toBeUndefined();
    expect(thread("parent").subagentReportTurns).toBe(1);
    expect(await parentReports(ctx)).toEqual(fresh);
    await message(ctx, "parent", "fresh", subagentReportMetadata(fresh));
    expect(thread("parent").subagentReportTurns).toBe(2);
  });

  it("holds a subagent's report until its own subagents are done", async () => {
    const { ctx, thread } = context();
    const child = await placeChild(ctx, "parent");
    const nested = await placeChild(ctx, child);
    await message(ctx, nested, "nested");

    await runTurn(ctx, child, "first");
    expect(thread(child).subagent).toMatchObject({ rest: "done" });
    expect(thread(child).subagent?.reportAt).toBeUndefined();
    const summaries = await handlerOf(tree)(ctx, { threadId: "parent" }) as Array<{ path: string; status: string }>;
    expect(summaries.map(({ path, status }) => [path, status])).toEqual([["1", "waiting"], ["1.1", "working"]]);

    await started(ctx, { threadId: nested, runId: "run-nested", assistantMessageId: "assistant-nested" });
    await finished(ctx, { threadId: nested, runId: "run-nested" });
    expect(await handlerOf(wakeTargets)(ctx, { threadId: nested })).toMatchObject({ threadIds: [child] });
    const sibling = await placeChild(ctx, child);
    const worker = await startAgentTurn(ctx, sibling, "sibling");
    await worker.stop();
    expect(await worker.finish("cancelled")).toMatchObject({ wake: [] });
    expect(thread(child).subagent?.reportAt).toBeUndefined();
    const pending = await handlerOf(pendingReports)(ctx, { threadId: child }) as { reports: Array<SubagentReportEntry & { reportedAt: number }> };
    await runTurn(ctx, child, "report", subagentReportMetadata(pending.reports));
    expect(thread(child).subagent?.reportAt).toEqual(expect.any(Number));
  });

  it("keeps the original wake target when a later turn stops before reconciliation queries it", async () => {
    const { ctx, thread } = context();
    const threadId = await placeChild(ctx, "parent");
    await runTurn(ctx, threadId, "original");
    const reportedAt = thread(threadId).subagent?.reportAt;
    const later = await startAgentTurn(ctx, threadId, "later");
    await later.stop();
    expect(await later.finish("cancelled")).toMatchObject({ wake: [] });
    expect(await handlerOf(wakeTargets)(ctx, { threadId, runId: "run-original" })).toMatchObject({ threadIds: ["parent"] });
    expect(thread(threadId).subagent?.reportAt).toBe(reportedAt);
  });

  it.each(["sibling", "child"])("keeps the report deferred when the %s is still busy", async (busy) => {
    const { ctx, thread } = context();
    const child = await placeChild(ctx, "parent");
    const nestedId = await placeChild(ctx, child);
    const nested = await startAgentTurn(ctx, nestedId, "nested");
    await runTurn(ctx, child, "child");
    const otherId = busy === "sibling" ? await placeChild(ctx, child) : child;
    const other = await startAgentTurn(ctx, otherId, "other");
    await nested.stop();
    expect(await nested.finish("cancelled")).toMatchObject({ wake: [] });
    expect(thread(child).subagent?.reportAt).toBeUndefined();
    await other.stop();
    expect(await other.finish("cancelled")).toMatchObject({ wake: busy === "sibling" ? ["parent"] : [] });
  });

  it.each(["before", "after"])("wakes the parent when a nested stop starts %s the child's completion", async (order) => {
    const { ctx, thread } = context();
    const child = await placeChild(ctx, "parent");
    const nested = await placeChild(ctx, child);
    const worker = await startAgentTurn(ctx, nested, "nested");
    if (order === "before") await worker.stop();
    await runTurn(ctx, child, "child");
    const completedAt = thread(child).updatedAt;
    expect(thread(child).subagent?.reportAt).toBeUndefined();
    if (order === "after") await worker.stop();
    expect(await worker.finish("cancelled")).toMatchObject({ wake: ["parent"] });
    expect(thread(child).subagent?.reportAt).toBe(completedAt);
    expect(thread(nested).subagent?.reportAt).toBeUndefined();
  });

  it("releases a finished child's report only once when its last nested turn stops", async () => {
    const { ctx, thread } = context();
    const child = await placeChild(ctx, "parent");
    const middle = await placeChild(ctx, child);
    const threadId = await placeChild(ctx, middle);
    const nested = await startAgentTurn(ctx, threadId, "nested");
    await runTurn(ctx, middle, "deferred");
    await runTurn(ctx, child, "child");
    const intermediate = await startAgentTurn(ctx, middle, "intermediate");
    await intermediate.stop();
    expect(await intermediate.finish("cancelled")).toMatchObject({ wake: [] });
    expect(thread(child).subagent?.reportAt).toBeUndefined();
    await nested.stop();
    await nested.reconcile();
    expect(await nested.targets()).toMatchObject({ threadIds: ["parent"] });
    expect(thread(threadId).subagent?.reportAt).toBeUndefined();
    const pending = await parentReports(ctx);
    expect(pending).toMatchObject([{ threadId: child, status: "done" }]);

    const replacement = await startAgentTurn(ctx, threadId, "pending");
    await replacement.stop();
    expect(await replacement.finish("cancelled")).toMatchObject({ wake: [] });
    await runTurn(ctx, middle, "middle");
    expect(await nested.finish("cancelled")).toMatchObject({ wake: ["parent"] });
    await message(ctx, "parent", "report", subagentReportMetadata(pending));
    expect(await nested.targets()).toMatchObject({ threadIds: [] });
    expect(thread(child).subagent?.reportAt).toBeUndefined();
  });

  it("holds a report while any deeper subagent is still working", async () => {
    const { ctx, thread } = context();
    const child = await placeChild(ctx, "parent");
    const nested = await placeChild(ctx, child);
    const deepest = await placeChild(ctx, nested);
    const worker = await startAgentTurn(ctx, deepest, "deepest");

    await runTurn(ctx, nested, "nested");
    await runTurn(ctx, child, "child");
    expect(thread(nested).subagent?.reportAt).toBeUndefined();
    expect(thread(child).subagent?.reportAt).toBeUndefined();
    await worker.stop();
    expect(await worker.fail()).toMatchObject({ wake: [child] });
    expect(await handlerOf(wakeTargets)(ctx, { threadId: deepest })).toMatchObject({ threadIds: [child] });
    expect(thread(child).subagent?.reportAt).toBeUndefined();
  });

  it("does not restart a stopped thread for reports that are still waiting", async () => {
    const { ctx } = context();
    const stopped = await startAgentTurn(ctx, "parent", "stopped");
    const child = await placeChild(ctx, "parent");
    const nested = await startAgentTurn(ctx, await placeChild(ctx, child), "nested");
    await runTurn(ctx, child, "child");
    await nested.stop();
    expect(await nested.finish("cancelled")).toMatchObject({ wake: [] });
    await stopped.stop();
    expect(await stopped.finish()).toMatchObject({ wake: [] });
    expect(await handlerOf(wakeTargets)(ctx, { threadId: child, runId: "run-child" })).toMatchObject({ threadIds: [] });
    const reconciled = await startAgentTurn(ctx, "parent", "reconciled");
    await reconciled.stop();
    await reconciled.reconcile();
    expect(await reconciled.targets()).toMatchObject({ threadIds: [] });
    expect(await reconciled.finish("cancelled")).toMatchObject({ wake: [] });
    await message(ctx, "parent", "queued");
    await finished(ctx, { threadId: "parent", runId: "run-queued", cancelledAssistantMessageId: "assistant-queued" });
    expect(await handlerOf(wakeTargets)(ctx, { threadId: "parent", runId: "run-queued" })).toMatchObject({ threadIds: [] });
    const aborted = await startAgentTurn(ctx, "parent", "aborted");
    expect(await aborted.finish("cancelled")).toMatchObject({ wake: ["parent"] });
    const normal = await startAgentTurn(ctx, "parent", "finished");
    expect(await normal.finish()).toMatchObject({ wake: ["parent"] });
  });

  it("stops taking subagent reports after too many turns without the user or the parent", async () => {
    const { ctx, thread } = context();
    const child = await finishChild(ctx);
    await ctx.db.patch(thread("parent")._id, { subagentReportTurns: MAX_SUBAGENT_REPORT_TURNS });
    await expect(message(ctx, "parent", "report", subagentReportMetadata(await parentReports(ctx))))
      .rejects.toMatchObject({ data: { code: "SUBAGENT_WAKE_STALE" } });
    await message(ctx, "parent", "user");
    expect(thread("parent").subagentReportTurns).toBe(0);

    await ctx.db.patch(thread(child.threadId)._id, { subagentReportTurns: MAX_SUBAGENT_REPORT_TURNS });
    await message(ctx, child.threadId, "from-parent", fromParentMetadata("1"));
    expect(thread(child.threadId).subagentReportTurns).toBe(0);
  });

  it.each<[string, number, (setup: BatchSetup) => Promise<unknown>, boolean]>([
    ["is the only one", 1, async () => undefined, true],
    ["is the last of several", 3, async ({ finish }) => { await finish(1); await finish(2); }, true],
    ["has a sibling that is still running", 2, async () => undefined, false],
    ["has a sibling whose turn is queued", 1, async ({ ctx }) => message(ctx, await placeChild(ctx, "parent"), "queued"), false],
    ["has a sibling whose own subagent is running", 2, async ({ ctx, children, finish }) => {
      await startAgentTurn(ctx, await placeChild(ctx, children[1]!), "nested");
      await finish(1);
    }, false],
    ["has a sibling with an unread nested report", 2, async ({ ctx, children, finish }) => {
      await runTurn(ctx, await placeChild(ctx, children[1]!), "nested");
      await finish(1);
    }, false],
    ["has a sibling whose nested report was read", 2, async ({ ctx, children, finish }) => {
      const nested = await placeChild(ctx, children[1]!);
      await runTurn(ctx, nested, "nested");
      await finish(1);
      const { reports } = await handlerOf(pendingReports)(ctx, { threadId: children[1]! }) as { reports: Array<SubagentReportEntry & { reportedAt: number }> };
      await runTurn(ctx, children[1]!, "read", subagentReportMetadata(reports));
    }, true],
    ["reports to a busy parent", 1, async ({ ctx }) => startAgentTurn(ctx, "parent", "parent"), false],
    ["reports to a parent that holds a Git lease", 1, async ({ ctx, thread }) =>
      ctx.db.patch(thread("parent")._id, { gitLease: { operationId: "ship", action: "commit_push", startedAt: Date.now() } }), false],
    ["reports to a parent whose Git lease ran out", 1, async ({ ctx, thread }) =>
      ctx.db.patch(thread("parent")._id, { gitLease: { operationId: "ship", action: "commit_push", startedAt: 1 } }), true],
    ["reports to a parent whose machine is being deleted", 1, async ({ ctx, thread }) =>
      ctx.db.patch(thread("parent")._id, { sandboxDeletionClaim: { attemptId: "delete-1", expiresAt: 1 } }), false],
  ])("decides whether the parent wakes at once when a subagent that ends %s", async (_case, count, arrange, now) => {
    const { ctx, thread } = context();
    const children: string[] = [];
    const turns: Array<Awaited<ReturnType<typeof startAgentTurn>>> = [];
    for (let index = 0; index < count; index += 1) {
      children.push(await placeChild(ctx, "parent"));
      turns.push(await startAgentTurn(ctx, children[index]!, `child-${index}`));
    }
    await arrange({ ctx, thread, children, finish: (index) => turns[index]!.finish() });
    const ended = await turns[0]!.finish();
    expect(ended).toMatchObject({ wake: ["parent"] });
    expect(ended.wakeNow).toEqual(now ? ["parent"] : undefined);
  });

  it("does not wake a shared subagent at once while its machine's thread holds a Git lease", async () => {
    const { ctx, thread } = context();
    const child = await placeChild(ctx, "parent");
    await runTurn(ctx, child, "child");
    for (const [id, gitLease] of [["free", undefined], ["leased", { operationId: "ship", action: "commit_push", startedAt: Date.now() }]] as const) {
      const nested = await startAgentTurn(ctx, await placeChild(ctx, child), id);
      await ctx.db.patch(thread("parent")._id, { gitLease });
      await ctx.db.patch(thread(child)._id, { updatedAt: 1 });
      const ended = await nested.finish();
      expect(ended).toMatchObject({ wake: [child] });
      expect(ended.wakeNow).toEqual(gitLease ? undefined : [child]);
    }
  });

  it("keeps the delay for a thread whose own turn just ended, also while it publishes", async () => {
    const { ctx, thread } = context();
    const user = await startAgentTurn(ctx, "parent", "user");
    const child = await placeChild(ctx, "parent");
    await runTurn(ctx, child, "early");
    expect(await user.finish()).toEqual({ autopilot: null, wake: ["parent"] });

    const late = await startAgentTurn(ctx, await placeChild(ctx, "parent"), "late");
    const automatic = await startAgentTurn(ctx, "parent", "automatic");
    await ctx.db.patch(thread("parent")._id, {
      autopilot: { ...initialAutopilotState({ enabled: true, repository: "acme/app", pullRequestNumber: 7, now: 1 }), automaticAssistantMessageId: "assistant-automatic" },
    });
    const published = await automatic.finish("succeeded");
    expect(published).toMatchObject({ autopilot: { automatic: true }, wake: ["parent"] });
    expect(published).not.toHaveProperty("wakeNow");
    expect(thread("parent").gitLease).toMatchObject({ action: "commit_push" });

    const ended = await late.finish();
    expect(ended).toMatchObject({ wake: ["parent"] });
    expect(ended).not.toHaveProperty("wakeNow");
  });

  it.each([
    { seconds: 1, now: false },
    { seconds: 60, now: true },
  ])("lets a message queued in the parent's turn go first when a subagent ends $seconds s after that turn", async ({ seconds, now }) => {
    vi.useFakeTimers({ toFake: ["Date"], now: 1_000_000 });
    const { ctx } = context();
    const parent = await startAgentTurn(ctx, "parent", "parent");
    const child = await startAgentTurn(ctx, await placeChild(ctx, "parent"), "child");
    await parent.finish("succeeded");
    vi.setSystemTime(1_000_000 + seconds * 1_000);
    const ended = await child.finish("succeeded");
    expect(ended).toMatchObject({ wake: ["parent"] });
    expect(ended.wakeNow).toEqual(now ? ["parent"] : undefined);
  });

  it("keeps the delay instead of walking a large tree of subagents", async () => {
    const { ctx } = context();
    const children = await Promise.all(Array.from({ length: 5 }, () => placeChild(ctx, "parent")));
    for (const child of children.slice(1)) {
      for (let index = 0; index < 6; index += 1) await draftChild(ctx, child);
    }
    const ended = await (await startAgentTurn(ctx, children[0]!, "child")).finish();
    expect(ended).toMatchObject({ wake: ["parent"] });
    expect(ended).not.toHaveProperty("wakeNow");
  });

  it("removes a thread's subagents with it", async () => {
    const { ctx, rows } = context();
    const child = await draftChild(ctx, "parent");
    await draftChild(ctx, child.threadId);
    await handlerOf(removeInternal)(withPurgeScheduler(ctx).ctx, { threadId: "parent", authorId: "owner" });
    expect(rows("threads")).toEqual([]);
  });
});
