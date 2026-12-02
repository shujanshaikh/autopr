import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("./lib/r2", async (importOriginal) => ({
  ...await importOriginal<typeof import("./lib/r2")>(),
  deleteR2Objects: async () => {},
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
import { MAX_PILOT_AUTOMATIC_TURNS, MAX_CREW_THREADS } from "./lib/pilot";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { createTurn } from "./messages";
import { beginGitOperation, createSideThread, markRunFinished, markRunStarted, recordAgentRunIssue, removeInternal } from "./threads";

const createHandler = handlerOf(create);
const createPilot = async (ctx: unknown, args: Parameters<typeof createHandler>[1]) => String(await createHandler(ctx, args));
const startCrew = async (ctx: unknown, args: { pilotThreadId: string; title: string }) =>
  String(await handlerOf(startCrewThread)(ctx, args));
const reportsOf = (value: unknown) => (value as { reports: Array<{ threadId: string; reportedAt: number }> }).reports;
const started = handlerOf(markRunStarted);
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
    projectId: "p1", name: " Mobile ", face: "compass", agentProvider: "codex", agentModel: "gpt-6.2-sol",
  });
  const crewId = await startCrew(setup.ctx, { pilotThreadId: pilotId, title: "Fix login" });
  return { ...setup, pilotId, crewId };
}

const runTurn = async (ctx: unknown, threadId: string, runId: string) => {
  await started(ctx, { threadId, runId });
  return await finished(ctx, { threadId, runId });
};

describe("pilots", () => {
  it("creates a Pilot and starts crew threads on their own machine and branch with its model", async () => {
    const { thread, pilotId, crewId } = await pilotWithCrew();
    expect(thread(pilotId)).toMatchObject({
      title: "Mobile",
      workspaceMode: "worktree",
      pilot: { face: "compass", organizationId: "org-1", automaticTurns: 0 },
    });
    expect(thread(crewId)).toMatchObject({
      title: "Fix login",
      pilotThreadId: pilotId,
      workspaceMode: "worktree",
      worktreeStatus: "pending",
      agentProvider: "codex",
      agentModel: "gpt-6.2-sol",
    });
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

    await ctx.db.patch(thread(pilotId)._id, { runReservation: undefined });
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

    await handlerOf(recordAgentRunIssue)(ctx, { threadId: crewId, issue: { runId: "run-2", message: "Could not start", occurredAt: 1 } });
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
    await started(ctx, { threadId: crewId, runId: "run-1" });
    expect(await begin()).toMatchObject({ acquired: false, reason: "busy" });
    await finished(ctx, { threadId: crewId, runId: "run-1" });

    const sideId = String(await handlerOf(createSideThread)(ctx, { parentThreadId: crewId }));
    await started(ctx, { threadId: sideId, runId: "run-side" });
    expect(await begin()).toMatchObject({ acquired: false, reason: "busy" });
    await finished(ctx, { threadId: sideId, runId: "run-side" });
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

    await ctx.db.patch(thread(pilotId)._id, { runReservation: undefined });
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

    await started(ctx, { threadId: crewId, runId: "run-busy" });
    await expect(add(ctx, { pilotThreadId: otherPilot, threadId: crewId })).rejects.toThrow();
    await handlerOf(removeFromCrew)(ctx, { threadId: crewId });
    await expect(add(ctx, { pilotThreadId: otherPilot, threadId: crewId })).rejects.toThrow();
    await finished(ctx, { threadId: crewId, runId: "run-busy" });
    await add(ctx, { pilotThreadId: pilotId, threadId: crewId });

    await add(ctx, { pilotThreadId: otherPilot, threadId: crewId });
    expect(thread(crewId).pilotThreadId).toBe(otherPilot);
    await expect(handlerOf(crewMember)(ctx, { pilotThreadId: pilotId, threadId: crewId })).rejects.toThrow();

    await handlerOf(removeFromCrew)(ctx, { threadId: crewId });
    expect(thread(crewId).pilotThreadId).toBeUndefined();
  });

  it("reports an archived crew thread as archived even when its last run failed", async () => {
    const { ctx, thread, pilotId, crewId } = await pilotWithCrew();
    const member = () => handlerOf(crewMember)(ctx, { pilotThreadId: pilotId, threadId: crewId });
    await ctx.db.patch(thread(crewId)._id, { agentRunIssue: { runId: "run-1", message: "Quota", occurredAt: 1 } });
    expect(await member()).toMatchObject({ status: "failed" });
    await ctx.db.patch(thread(crewId)._id, { settledOverride: "settled" });
    expect(await member()).toMatchObject({ status: "archived" });
  });

  it("caps the number of active crew threads", async () => {
    const { ctx, pilotId } = await pilotWithCrew();
    for (let index = 1; index < MAX_CREW_THREADS; index += 1) {
      await startCrew(ctx, { pilotThreadId: pilotId, title: `Thread ${index}` });
    }
    await expect(startCrew(ctx, { pilotThreadId: pilotId, title: "One too many" })).rejects.toThrow();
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
    for (const merged of [crewId, otherId]) await ctx.db.patch(thread(merged)._id, { githubPullRequestState: "merged" });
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
      else await handlerOf(removeInternal)(ctx, { authorId: "owner", threadId: pilotId });

      expect(thread(crewId).pilotThreadId).toBeUndefined();
      expect(rows("driveFiles")).toHaveLength(0);
      if (end === "demote") expect(thread(pilotId).pilot).toBeUndefined();
      else expect(rows("threads").map((row) => row.threadId)).toEqual([crewId]);
    }
  });

  it("mounts the Pilot's Drive for the Pilot and its crew only", async () => {
    const { ctx, rows, pilotId, crewId } = await pilotWithCrew();
    const tokenHash = await hashAgentPersistenceToken("token");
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
