import { Effect } from "effect";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("./lib/r2", async (importOriginal) => ({
  ...await importOriginal<typeof import("./lib/r2")>(),
  deleteR2Objects: () => Effect.void,
}));

import {
  addToCrew,
  create,
  crewMember,
  demote,
  pendingReports,
  promote,
  removeFromCrew,
  restoreReports,
  setArchived,
  setNeedsYouInternal,
  startCrewThread,
} from "./pilots";
import { agentGrantInternal, commitInternal } from "./drive";
import { hashAgentPersistenceToken } from "./lib/agentPersistence";
import { MAX_PILOT_AUTOMATIC_TURNS } from "@autopr/shared/pilot";
import { MAX_CREW_THREADS } from "./lib/pilot";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { withPurgeScheduler } from "./lib/scheduler.test-helper";
import { createTurn } from "./messages";
import {
  beginGitOperation,
  createSideThread,
  handOverRunFromAgentInternal,
  markRunFinished,
  markRunFinishedFromAgentInternal,
  markRunStarted,
  recordAgentRunIssue,
  recordAgentRunIssueFromAgentInternal,
  removeInternal,
  stopActiveTurn,
} from "./threads";

const createHandler = handlerOf(create);
const createPilot = async (ctx: unknown, args: Parameters<typeof createHandler>[1]) => String(await createHandler(ctx, args));
const startCrew = async (ctx: unknown, args: { pilotThreadId: string; title: string }) =>
  String(await handlerOf(startCrewThread)(ctx, args));
const reportsOf = (value: unknown) => (value as { reports: Array<{ threadId: string; reportedAt: number }> }).reports;
const markStarted = handlerOf(markRunStarted);
const finished = handlerOf(markRunFinished);
const pending = handlerOf(pendingReports);
const deliver = (ctx: unknown, pilotId: string, reports: Array<{ threadId: string; reportedAt: number }>, id = "report") =>
  turn(ctx, {
    projectId: "p1",
    threadId: pilotId,
    assistantMessageId: `assistant-${id}`,
    userMessage: {
      messageId: `user-${id}`,
      parts: [{ type: "text", text: "Crew report" }],
      metadata: { pilot: { kind: "crew_report", name: "Mobile", reports: reports.map((report) => ({ ...report, title: "Fix login", status: "idle" })) } },
    },
  });
const turn = handlerOf(createTurn);

function context(seed: Parameters<typeof fakeDb>[0] = {}) {
  const { db, rows } = fakeDb({
    projects: [
      { projectId: "p1", authorId: "owner", repoFullName: "acme/app", sandboxStatus: "ready", defaultBranch: "main" },
      { projectId: "p2", authorId: "owner", repoFullName: "acme/other", sandboxStatus: "ready", defaultBranch: "main" },
    ],
    ...seed,
  });
  const ctx = { db, auth: { getUserIdentity: async () => ({ subject: "owner", org_id: "org-1" }) } };
  const thread = (threadId: string) => rows("threads").find((row) => row.threadId === threadId)!;
  return { ctx, rows, thread };
}

async function pilotWithCrew() {
  const setup = context();
  const pilotId = await createPilot(setup.ctx, {
    projectId: "p1", name: " Mobile ", face: "scholar", agentProvider: "openai", agentModel: "gpt-6.2-sol",
  });
  const crewId = await startCrew(setup.ctx, { pilotThreadId: pilotId, title: "Fix login" });
  return { ...setup, pilotId, crewId };
}

type Ctx = ReturnType<typeof context>["ctx"];

const started = async (ctx: Ctx, args: { threadId: string; runId: string; assistantMessageId: string }) => {
  const row = await ctx.db.query("threads").withIndex("by_thread_id", (q) => q.eq("threadId", args.threadId)).unique();
  await ctx.db.patch(row!._id, { run: { status: "queued", assistantMessageId: args.assistantMessageId, expiresAt: Date.now() + 60_000 } });
  return await markStarted(ctx, args);
};

const runTurn = async (ctx: Ctx, threadId: string, runId: string) => {
  await started(ctx, { threadId, runId, assistantMessageId: `reply-${runId}` });
  return await finished(ctx, { threadId, runId });
};

const agentTurn = async (ctx: Ctx, threadId: string, id: string) => {
  const assistantMessageId = `assistant-${id}`;
  const grant = { threadId, assistantMessageId, tokenHash: "hash" };
  await turn(ctx, {
    projectId: "p1", threadId, assistantMessageId, agentPersistenceTokenHash: grant.tokenHash,
    userMessage: { messageId: `user-${id}`, parts: [] },
  });
  await markStarted(ctx, { threadId, runId: `run-${id}`, assistantMessageId });
  return {
    grant,
    finish: (outcome: "succeeded" | "cancelled" = "succeeded", runId = `run-${id}`) =>
      handlerOf(markRunFinishedFromAgentInternal)(ctx, { ...grant, runId, outcome }),
    fail: () => handlerOf(recordAgentRunIssueFromAgentInternal)(ctx, {
      ...grant, issue: { runId: `run-${id}`, message: "Worker died", occurredAt: 1 },
    }),
  };
};

describe("pilots", () => {
  it.each(["finish", "fail"] as const)("tells the worker of a Pilot turn that ends by %s whether a crew report is waiting", async (end) => {
    const { ctx, thread, pilotId, crewId } = await pilotWithCrew();
    const quiet = await agentTurn(ctx, pilotId, "quiet");
    expect(await quiet[end]()).toMatchObject({ crewReportsWaiting: false });

    const busy = await agentTurn(ctx, pilotId, "busy");
    const crew = await agentTurn(ctx, crewId, "crew");
    expect(await crew.finish()).not.toHaveProperty("crewReportsWaiting");
    const { crewReportAt } = thread(crewId);
    await expect(deliver(ctx, pilotId, [{ threadId: crewId, reportedAt: Number(crewReportAt) }])).rejects.toThrow();
    expect(await busy[end]()).toMatchObject({ crewReportsWaiting: true });

    await deliver(ctx, pilotId, [{ threadId: crewId, reportedAt: Number(crewReportAt) }], "delivered");
    expect(thread(crewId).crewReportAt).toBeUndefined();
  });

  it("still sees a waiting report when the Pilot's run was already settled, replaced, or handed over", async () => {
    const { ctx, pilotId, crewId } = await pilotWithCrew();
    await runTurn(ctx, crewId, "run-crew");

    const settledRun = await agentTurn(ctx, pilotId, "settled");
    await finished(ctx, { threadId: pilotId, runId: "run-settled" });
    expect(await settledRun.finish()).toMatchObject({ crewReportsWaiting: true });

    const replaced = await agentTurn(ctx, pilotId, "replaced");
    await finished(ctx, { threadId: pilotId, runId: "run-replaced" });
    const next = await agentTurn(ctx, pilotId, "next");
    expect(await replaced.finish()).toMatchObject({ crewReportsWaiting: true });

    await handlerOf(handOverRunFromAgentInternal)(ctx, { ...next.grant, fromRunId: "run-next", toRunId: "run-later" });
    expect(await next.finish("succeeded", "run-later")).toMatchObject({ crewReportsWaiting: true });
  });

  it("still sees reports that wait for a paused Pilot, and reads no crew for a stopped one", async () => {
    const { ctx, thread, pilotId, crewId } = await pilotWithCrew();
    await runTurn(ctx, crewId, "run-crew");
    const paused = await agentTurn(ctx, pilotId, "paused");
    await ctx.db.patch(thread(pilotId)._id, { pilot: { ...thread(pilotId).pilot as object, automaticTurns: MAX_PILOT_AUTOMATIC_TURNS } });
    expect(await paused.finish()).toMatchObject({ crewReportsWaiting: true });

    const stopped = await agentTurn(ctx, pilotId, "stopped");
    expect(await stopped.finish("cancelled")).not.toHaveProperty("crewReportsWaiting");
    expect(thread(crewId).crewReportAt).toEqual(expect.any(Number));
  });

  it("sees a report that was put back while the Pilot was busy", async () => {
    const { ctx, thread, pilotId, crewId } = await pilotWithCrew();
    await runTurn(ctx, crewId, "run-crew");
    const reports = [{ threadId: crewId, reportedAt: Number(thread(crewId).crewReportAt) }];
    await deliver(ctx, pilotId, reports);
    await ctx.db.patch(thread(pilotId)._id, { run: undefined });
    const busy = await agentTurn(ctx, pilotId, "busy");
    await handlerOf(restoreReports)(ctx, { pilotThreadId: pilotId, messageId: "user-report", reports });
    expect(await busy.finish()).toMatchObject({ crewReportsWaiting: true });
  });

  it("reports a finished crew turn to the Pilot once, and pauses after too many turns without the user", async () => {
    const { ctx, thread, pilotId, crewId } = await pilotWithCrew();
    await runTurn(ctx, crewId, "run-1");
    const ready = await pending(ctx, { pilotThreadId: pilotId });
    expect(ready).toMatchObject({ status: "ready", pilot: { projectId: "p1", name: "Mobile" }, reports: [{ threadId: crewId, status: "idle" }] });

    await deliver(ctx, pilotId, reportsOf(ready).map(({ threadId, reportedAt }) => ({ threadId, reportedAt })));
    expect(thread(crewId).crewReportAt).toBeUndefined();
    expect(thread(pilotId).pilot).toMatchObject({ automaticTurns: 1 });
    expect(await pending(ctx, { pilotThreadId: pilotId })).toMatchObject({ status: "ready", reports: [] });

    await ctx.db.patch(thread(pilotId)._id, { pilot: { ...thread(pilotId).pilot as object, automaticTurns: MAX_PILOT_AUTOMATIC_TURNS } });
    await runTurn(ctx, crewId, "run-2");
    expect(await pending(ctx, { pilotThreadId: pilotId })).toEqual({ status: "paused" });
  });

  it("hears nothing from a crew thread whose turn was stopped", async () => {
    const { ctx, thread, pilotId, crewId } = await pilotWithCrew();
    await started(ctx, { threadId: crewId, runId: "run-1", assistantMessageId: "reply-1" });
    await handlerOf(stopActiveTurn)(ctx, { threadId: crewId, runId: "run-1" });
    await finished(ctx, { threadId: crewId, runId: "run-1" });
    expect(thread(crewId).run).toBeUndefined();
    expect(await pending(ctx, { pilotThreadId: pilotId })).toMatchObject({ reports: [] });
  });

  it("keeps a report that arrived after the Pilot read its reports", async () => {
    const { ctx, thread, pilotId, crewId } = await pilotWithCrew();
    await runTurn(ctx, crewId, "run-1");
    const first = thread(crewId).crewReportAt as number;
    await ctx.db.patch(thread(crewId)._id, { crewReportAt: first + 5 });
    await deliver(ctx, pilotId, [{ threadId: crewId, reportedAt: first }]);
    expect(thread(crewId).crewReportAt).toBe(first + 5);
  });

  it("puts a delivered report back when its turn never launched, unless a newer one is waiting", async () => {
    const { ctx, thread, pilotId, crewId } = await pilotWithCrew();
    await runTurn(ctx, crewId, "run-1");
    const first = thread(crewId).crewReportAt as number;
    const restore = (messageId: string) =>
      handlerOf(restoreReports)(ctx, { pilotThreadId: pilotId, messageId, reports: [{ threadId: crewId, reportedAt: first }] });

    await restore("user-never-created");
    expect(thread(crewId).crewReportAt).toBe(first);
    expect(thread(pilotId).pilot).toMatchObject({ automaticTurns: 0 });

    await deliver(ctx, pilotId, [{ threadId: crewId, reportedAt: first }]);
    expect(thread(pilotId).pilot).toMatchObject({ automaticTurns: 1 });
    await restore("user-report");
    expect(thread(crewId).crewReportAt).toBe(first);
    expect(thread(pilotId).pilot).toMatchObject({ automaticTurns: 0 });

    await ctx.db.patch(thread(pilotId)._id, { run: undefined });
    await deliver(ctx, pilotId, [{ threadId: crewId, reportedAt: first }], "second");
    await ctx.db.patch(thread(crewId)._id, { crewReportAt: first + 9 });
    await restore("user-second");
    expect(thread(crewId).crewReportAt).toBe(first + 9);
    expect(thread(pilotId).pilot).toMatchObject({ automaticTurns: 0 });
  });

  it("reports each run once, including a run that failed before it started", async () => {
    const { ctx, thread, pilotId, crewId } = await pilotWithCrew();
    await runTurn(ctx, crewId, "run-1");
    const first = thread(crewId).crewReportAt as number;
    await deliver(ctx, pilotId, [{ threadId: crewId, reportedAt: first }]);
    await finished(ctx, { threadId: crewId, runId: "run-1" });
    expect(thread(crewId).crewReportAt).toBeUndefined();

    await turn(ctx, { projectId: "p1", threadId: crewId, assistantMessageId: "assistant-2", userMessage: { messageId: "user-2", parts: [] } });
    await handlerOf(recordAgentRunIssue)(ctx, {
      threadId: crewId, assistantMessageId: "assistant-2", issue: { runId: "run-2", message: "Could not start", occurredAt: 1 },
    });
    expect(thread(crewId).crewReportAt).toEqual(expect.any(Number));
    expect(await pending(ctx, { pilotThreadId: pilotId })).toMatchObject({ reports: [{ threadId: crewId, status: "failed" }] });
  });

  it("keeps the count of what needs the user in step with the Pilot's digest", async () => {
    const { ctx, thread, pilotId } = await pilotWithCrew();
    const scheduled: unknown[][] = [];
    const withScheduler = { ...ctx, scheduler: { runAfter: async (...args: unknown[]) => void scheduled.push(args) } };
    const file = (path: string) => ({ drive: `pilot:${pilotId}`, path, r2Key: `drive/owner/${path}`, sizeBytes: 5 });

    await handlerOf(commitInternal)(withScheduler as never, { authorId: "owner", upserts: [file("NOTES.md")], deletes: [] });
    expect(scheduled).toHaveLength(0);
    await handlerOf(commitInternal)(withScheduler as never, { authorId: "owner", upserts: [file("DIGEST.md")], deletes: [] });
    expect(scheduled.map((call) => call[2])).toEqual([{ authorId: "owner", drive: `pilot:${pilotId}` }]);

    const count = (needsYou: number, digestKey: string | null) =>
      handlerOf(setNeedsYouInternal)(ctx, { authorId: "owner", pilotThreadId: pilotId, needsYou, digestKey });
    await count(3, "drive/owner/DIGEST.md");
    expect(thread(pilotId).pilot).toMatchObject({ needsYou: 3 });
    await count(9, "drive/owner/an-older-digest");
    await count(0, null);
    expect(thread(pilotId).pilot).toMatchObject({ needsYou: 3 });
  });

  it("does not take the Git lease for a thread that started another turn", async () => {
    const { ctx, crewId } = await pilotWithCrew();
    const begin = () => handlerOf(beginGitOperation)(ctx, {
      threadId: crewId, projectId: "p1", operationId: "op-1", action: "commit_push_create_pr", requireIdle: true,
    });
    await started(ctx, { threadId: crewId, runId: "run-1", assistantMessageId: "reply-1" });
    expect(await begin()).toMatchObject({ acquired: false, reason: "busy" });
    await finished(ctx, { threadId: crewId, runId: "run-1" });

    const sideId = String(await handlerOf(createSideThread)(ctx, { parentThreadId: crewId }));
    await started(ctx, { threadId: sideId, runId: "run-side", assistantMessageId: "reply-side" });
    expect(await begin()).toMatchObject({ acquired: false, reason: "busy" });
    await finished(ctx, { threadId: sideId, runId: "run-side", assistantMessageId: "reply-side" });
    expect(await begin()).toMatchObject({ acquired: true });
  });

  it("counts crew-report turns, refuses them once archived, and lets a user message reset both", async () => {
    const { ctx, thread, pilotId } = await pilotWithCrew();
    await ctx.db.patch(thread(pilotId)._id, { pilot: { ...thread(pilotId).pilot as object, automaticTurns: 7 } });
    const message = (id: string, metadata?: unknown) => ({
      projectId: "p1", threadId: pilotId, assistantMessageId: `assistant-${id}`,
      userMessage: { messageId: `user-${id}`, parts: [{ type: "text", text: "hi" }], metadata },
    });
    const report = { pilot: { kind: "crew_report", name: "Mobile" } };

    await turn(ctx, message("report", report));
    expect(thread(pilotId).pilot).toMatchObject({ automaticTurns: 8 });

    await ctx.db.patch(thread(pilotId)._id, { run: undefined });
    await handlerOf(setArchived)(ctx, { threadId: pilotId, archived: true });
    await expect(turn(ctx, message("stale", report))).rejects.toThrow();

    await ctx.db.patch(thread(pilotId)._id, { pilot: { ...thread(pilotId).pilot as object, automaticTurns: 7 } });
    await turn(ctx, message("user"));
    expect(thread(pilotId).pilot).toMatchObject({ automaticTurns: 0, archivedAt: undefined });
  });

  it("does not wake an archived Pilot and leaves its crew threads as they were", async () => {
    const { ctx, thread, pilotId, crewId } = await pilotWithCrew();
    await handlerOf(setArchived)(ctx, { threadId: pilotId, archived: true });
    expect(thread(crewId).settledOverride).toBeUndefined();
    await runTurn(ctx, crewId, "run-1");
    expect(await pending(ctx, { pilotThreadId: pilotId })).toEqual({ status: "archived" });

    await handlerOf(setArchived)(ctx, { threadId: pilotId, archived: false });
    expect(await pending(ctx, { pilotThreadId: pilotId })).toMatchObject({ status: "ready", reports: [{ threadId: crewId }] });
  });

  it("takes only regular threads from its own project, and moves a thread between crews", async () => {
    const { ctx, thread, pilotId, crewId } = await pilotWithCrew();
    const otherPilot = await createPilot(ctx, { projectId: "p1", name: "Web" });
    const foreignPilot = await createPilot(ctx, { projectId: "p2", name: "Other" });
    const add = handlerOf(addToCrew);

    await expect(add(ctx, { pilotThreadId: pilotId, threadId: otherPilot })).rejects.toThrow();
    await expect(add(ctx, { pilotThreadId: foreignPilot, threadId: crewId })).rejects.toThrow();
    await expect(handlerOf(promote)(ctx, { threadId: crewId, name: "Nested" })).rejects.toThrow();

    await started(ctx, { threadId: crewId, runId: "run-busy", assistantMessageId: "reply-busy" });
    await expect(add(ctx, { pilotThreadId: otherPilot, threadId: crewId })).rejects.toThrow();
    await handlerOf(removeFromCrew)(ctx, { threadId: crewId });
    await expect(add(ctx, { pilotThreadId: otherPilot, threadId: crewId })).rejects.toThrow();
    await finished(ctx, { threadId: crewId, runId: "run-busy", assistantMessageId: "reply-busy" });
    await add(ctx, { pilotThreadId: pilotId, threadId: crewId });

    await add(ctx, { pilotThreadId: otherPilot, threadId: crewId });
    expect(thread(crewId).pilotThreadId).toBe(otherPilot);
    await expect(handlerOf(crewMember)(ctx, { pilotThreadId: pilotId, threadId: crewId })).rejects.toThrow();

    await handlerOf(removeFromCrew)(ctx, { threadId: crewId });
    expect(thread(crewId).pilotThreadId).toBeUndefined();
  });

  it("does not let a Pilot message reactivate an archived crew thread into a full crew", async () => {
    const { ctx, thread, pilotId, crewId } = await pilotWithCrew();
    await ctx.db.patch(thread(crewId)._id, { settledOverride: "settled" });
    for (let index = 0; index < MAX_CREW_THREADS; index += 1) {
      await startCrew(ctx, { pilotThreadId: pilotId, title: `Thread ${index}` });
    }
    const message = (id: string, metadata?: unknown) => ({
      projectId: "p1", threadId: crewId, assistantMessageId: `assistant-${id}`,
      userMessage: { messageId: `user-${id}`, parts: [{ type: "text", text: "One more fix" }], metadata },
    });

    await expect(turn(ctx, message("pilot", { pilot: { kind: "from_pilot", name: "Mobile" } }))).rejects.toThrow();
    expect(thread(crewId).settledOverride).toBe("settled");
    await turn(ctx, message("user"));
    expect(thread(crewId).settledOverride).toBeUndefined();
  });

  it("counts a reserved turn toward the crew limit, even for a thread whose pull request is merged", async () => {
    const { ctx, thread, pilotId, crewId } = await pilotWithCrew();
    const otherId = await startCrew(ctx, { pilotThreadId: pilotId, title: "Add push" });
    for (const merged of [crewId, otherId]) await ctx.db.patch(thread(merged)._id, { pullRequest: { imported: { state: "merged" } } });
    for (let index = 0; index < MAX_CREW_THREADS - 1; index += 1) {
      await startCrew(ctx, { pilotThreadId: pilotId, title: `Thread ${index}` });
    }
    const reactivate = (threadId: string) => turn(ctx, {
      projectId: "p1", threadId, assistantMessageId: `assistant-${threadId}`,
      userMessage: {
        messageId: `user-${threadId}`,
        parts: [{ type: "text", text: "One more fix" }],
        metadata: { pilot: { kind: "from_pilot", name: "Mobile" } },
      },
    });

    await reactivate(crewId);
    await expect(reactivate(otherId)).rejects.toThrow();
    await expect(startCrew(ctx, { pilotThreadId: pilotId, title: "One too many" })).rejects.toThrow();
  });

  it("returns the crew and deletes the Pilot's Drive on demote and on delete", async () => {
    for (const end of ["demote", "delete"] as const) {
      const { ctx, rows, thread, pilotId, crewId } = await pilotWithCrew();
      await ctx.db.insert("driveFiles", { authorId: "owner", drive: `pilot:${pilotId}`, path: "NOTES.md", r2Key: "k1", sizeBytes: 3 });
      if (end === "demote") await handlerOf(demote)(ctx, { threadId: pilotId });
      else {
        const purge = withPurgeScheduler(ctx);
        await handlerOf(removeInternal)(purge.ctx, { authorId: "owner", threadId: pilotId });
        await purge.runAll();
      }

      expect(thread(crewId).pilotThreadId).toBeUndefined();
      expect(rows("driveFiles")).toHaveLength(0);
      if (end === "demote") expect(thread(pilotId).pilot).toBeUndefined();
      else expect(rows("threads").map((row) => row.threadId)).toEqual([crewId]);
    }
  });

  it("mounts the Pilot's Drive for the Pilot and its crew only", async () => {
    const { ctx, rows, pilotId, crewId } = await pilotWithCrew();
    const tokenHash = await Effect.runPromise(hashAgentPersistenceToken("token"));
    const plainId = await startCrew(ctx, { pilotThreadId: pilotId, title: "Released" });
    await handlerOf(removeFromCrew)(ctx, { threadId: plainId });
    for (const row of rows("threads")) {
      await ctx.db.insert("messages", {
        threadId: row.threadId, projectId: row.projectId, authorId: row.authorId,
        messageId: `assistant-${row.threadId}`, role: "assistant", agentPersistenceTokenHash: tokenHash,
      });
    }
    const grant = (threadId: string) => handlerOf(agentGrantInternal)(ctx as never, { threadId, tokenHash, assistantMessageId: `assistant-${threadId}` });

    expect(await grant(pilotId)).toMatchObject({ pilotThreadId: pilotId, pilotRole: "pilot" });
    expect(await grant(crewId)).toMatchObject({ pilotThreadId: pilotId, pilotRole: "crew" });
    expect(await grant(plainId)).not.toHaveProperty("pilotThreadId");
  });
});
