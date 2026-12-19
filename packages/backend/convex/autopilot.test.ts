import { afterAll, assert, beforeAll, describe, expect, it, vi } from "vite-plus/test";

import { claimReview, observe, recordReview, setEnabled, settleWake, threadsForPullRequest } from "./autopilot";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { AUTOPR_SERVER_ISSUER, AUTOPR_SERVER_SUBJECT } from "./lib/serverIdentity";
import { createTurn } from "./messages";
import {
  beginGitOperation,
  handOverRunFromAgentInternal,
  markPullRequestCreated,
  markRunFinished,
  markRunFinishedFromAgentInternal,
  markRunStarted,
  recordAgentRunIssue,
  recordAgentRunIssueFromAgentInternal,
  type RunFinishedFromAgent,
  stopActiveTurn,
} from "./threads";

const created = handlerOf(markPullRequestCreated);
const lookup = handlerOf(threadsForPullRequest);
const observed = handlerOf(observe);
const settled = handlerOf(settleWake);
const toggled = handlerOf(setEnabled);
const claim = handlerOf(claimReview);
const record = handlerOf(recordReview);
const started = handlerOf(markRunStarted);
const finished = handlerOf(markRunFinishedFromAgentInternal);
const turn = handlerOf(createTurn);
const beginGit = handlerOf(beginGitOperation);
const finishedByUser = handlerOf(markRunFinished);

beforeAll(() => vi.stubEnv("WORKOS_CLIENT_ID", "client_test"));
afterAll(() => vi.unstubAllEnvs());

function context() {
  const { db, rows } = fakeDb({
    projects: [{ projectId: "project-1", authorId: "owner", repoFullName: "Acme/App", repoOwner: "Acme", repoName: "App" }],
    threads: [{ threadId: "thread-1", projectId: "project-1", authorId: "owner" }],
    messages: [{ messageId: "assistant-1", threadId: "thread-1", projectId: "project-1", authorId: "owner", role: "assistant", agentPersistenceTokenHash: "hash" }],
  });
  const as = (identity: { subject: string; issuer?: string; client_id?: string } | null) => ({ db, auth: { getUserIdentity: async () => identity } });
  return {
    owner: as({ subject: "owner", issuer: "https://api.workos.com/", client_id: "client_test" }),
    server: as({ subject: AUTOPR_SERVER_SUBJECT, issuer: AUTOPR_SERVER_ISSUER }),
    stranger: as({ subject: AUTOPR_SERVER_SUBJECT, issuer: "https://api.workos.com/", client_id: "client_test" }),
    thread: () => rows("threads")[0]!,
  };
}

const cursorOf = (thread: () => Record<string, unknown>) =>
  String((thread().autopilot as { feedbackCursor?: string } | undefined)?.feedbackCursor);
const ciFailed = { status: "needs_fix", reason: "ci" } as const;
const ciWake = { kind: "ci", key: "ci:a1" } as const;
const grant = { threadId: "thread-1", assistantMessageId: "assistant-1", tokenHash: "hash" };
const autoTurn = {
  projectId: "project-1",
  threadId: "thread-1",
  userMessage: { messageId: "wake-1", parts: [] },
  assistantMessageId: "assistant-auto",
  agentPersistenceTokenHash: "auto-hash",
};
const autoGrant = { threadId: "thread-1", assistantMessageId: "assistant-auto", tokenHash: "auto-hash" };
const userTurn = (messageId: string) => ({
  projectId: "project-1",
  threadId: "thread-1",
  userMessage: { messageId, parts: [] },
  assistantMessageId: `assistant-for-${messageId}`,
});

describe("autopilot", () => {
  it("turns on for pull requests Autopr opens and maps the repository and number back to the thread", async () => {
    const { owner, server, stranger } = context();
    await created({ ...owner, auth: { getUserIdentity: async () => ({ subject: "owner", org_id: "org_1" }) } }, {
      threadId: "thread-1", branch: "feature", url: "https://github.com/Acme/App/pull/7", number: 7,
    });
    expect(await lookup(server, { repository: "acme/app", number: 7 }))
      .toEqual([{ threadId: "thread-1", authorId: "owner", organizationId: "org_1" }]);
    expect(await lookup(server, { repository: "acme/app", number: 8 })).toEqual([]);
    await expect(lookup(stranger, { repository: "acme/app", number: 7 })).rejects.toThrow();
  });

  it("queues a wake behind an active run and hands it back when that run finishes", async () => {
    const { owner, thread } = context();
    await created(owner, { threadId: "thread-1", branch: "feature", url: "u", number: 7 });
    thread().run = { status: "running", runId: "run-user", assistantMessageId: "assistant-1" };
    expect(await observed(owner, { threadId: "thread-1", feedbackCursor: cursorOf(thread), headSha: "a1", readiness: ciFailed, candidates: [ciWake] }))
      .toEqual({ action: "queue" });
    expect(thread().autopilot).toMatchObject({ readiness: ciFailed });
    expect(((await finished(owner, { ...grant, runId: "run-user", outcome: "succeeded" })) as RunFinishedFromAgent).autopilot)
      .toMatchObject({ threadId: "thread-1", authorId: "owner", pullRequestKey: "acme/app#7", runId: "run-user", automatic: false });
    expect(thread().gitLease).toBeUndefined();
    expect(await observed(owner, { threadId: "thread-1", feedbackCursor: cursorOf(thread), headSha: "a1", readiness: ciFailed, candidates: [ciWake] }))
      .toEqual({ action: "start", wake: ciWake });
  });

  it.each([
    { kind: "automatic", automatic: { wakeKey: ciWake.key }, followUp: null },
    { kind: "user", automatic: undefined, followUp: { automatic: false } },
  ])("handles a pending conflict when a stopped $kind run reports an error", async ({ automatic, followUp }) => {
    const { owner, thread } = context();
    const { threadId, assistantMessageId } = autoGrant;
    const runId = "run-1";
    await created(owner, { threadId, branch: "feature", url: "u", number: 7 });
    if (automatic) {
      await observed(owner, { threadId, feedbackCursor: cursorOf(thread), headSha: "a1", readiness: ciFailed, candidates: [ciWake] });
    }
    await turn(owner, { ...autoTurn, automatic });
    await started(owner, { threadId, runId, assistantMessageId });
    expect(await observed(owner, {
      threadId, feedbackCursor: cursorOf(thread), headSha: "a1",
      readiness: { status: "needs_fix", reason: "conflict" }, candidates: [{ kind: "conflict", key: "conflict:a1" }],
    })).toEqual({ action: "queue" });
    expect(await handlerOf(stopActiveTurn)(owner, { threadId, runId })).toBe(runId);
    const result = await handlerOf(recordAgentRunIssueFromAgentInternal)(owner, {
      ...autoGrant, issue: { runId, message: "Model error", occurredAt: Date.now() },
    });
    expect(result).toMatchObject({ autopilot: followUp });
    if (automatic) expect(await finishedByUser(owner, { threadId, runId })).toBeNull();
  });

  it("puts a busy start back to pending without spending a turn or moving the feedback cursor", async () => {
    const { owner, thread } = context();
    await created(owner, { threadId: "thread-1", branch: "feature", url: "u", number: 7 });
    const cursor = thread().autopilot;
    const review = { kind: "review", key: "review:c1", feedbackCursor: "2030-01-01T00:00:00Z" } as const;
    await observed(owner, { threadId: "thread-1", feedbackCursor: cursorOf(thread), headSha: "a1", readiness: ciFailed, candidates: [review] });
    expect(await settled(owner, { threadId: "thread-1", key: review.key, outcome: "busy" })).toEqual({ idle: true, gitBusy: false });
    expect(thread().autopilot).toMatchObject({ pendingWake: true, turns: 0, handledWakeKeys: [] });
    expect(thread().autopilot).toMatchObject({ feedbackCursor: (cursor as { feedbackCursor: string }).feedbackCursor });
    expect(await settled(owner, { threadId: "thread-1", key: review.key, outcome: "busy" })).toEqual({ idle: false, gitBusy: false });
  });

  it("reports a Git lease holding a wake so the worker can schedule another evaluation", async () => {
    const { owner, thread } = context();
    await created(owner, { threadId: "thread-1", branch: "feature", url: "u", number: 7 });
    await observed(owner, {
      threadId: "thread-1",
      feedbackCursor: cursorOf(thread),
      headSha: "a1",
      readiness: ciFailed,
      candidates: [ciWake],
    });
    thread().gitLease = { operationId: "manual", action: "commit", startedAt: Date.now() };
    expect(
      await settled(owner, { threadId: "thread-1", key: ciWake.key, outcome: "busy" }),
    ).toEqual({ idle: false, gitBusy: true });
    expect(thread().autopilot).toMatchObject({ pendingWake: true, handledWakeKeys: [] });
  });

  it("claims the automatic turn with its message and reserves the Git lease for publishing only on success", async () => {
    const { owner, thread } = context();
    await created(owner, { threadId: "thread-1", branch: "feature", url: "u", number: 7 });
    await observed(owner, { threadId: "thread-1", feedbackCursor: cursorOf(thread), headSha: "a1", readiness: ciFailed, candidates: [ciWake] });
    await turn(owner, { ...autoTurn, automatic: { wakeKey: ciWake.key, feedbackCursor: "2030-01-01T00:00:00Z" } });
    expect(thread().autopilot).toMatchObject({ automaticAssistantMessageId: "assistant-auto", feedbackCursor: "2030-01-01T00:00:00Z" });
    await started(owner, { threadId: "thread-1", runId: "run-auto", assistantMessageId: "assistant-auto" });
    expect(((await finished(owner, { ...autoGrant, runId: "run-auto", outcome: "succeeded" })) as RunFinishedFromAgent).autopilot).toMatchObject({ automatic: true });
    expect(thread()).toMatchObject({ gitLease: { operationId: "autopilot-run-auto" } });
    await expect(turn(owner, userTurn("user-1"))).rejects.toThrow();
    expect(await beginGit(owner, { threadId: "thread-1", projectId: "project-1", operationId: "autopilot-run-auto", action: "commit_push" }))
      .toMatchObject({ acquired: true });
  });

  it("refuses an automatic turn after the user turns autopilot off", async () => {
    const { owner, thread } = context();
    await created(owner, { threadId: "thread-1", branch: "feature", url: "u", number: 7 });
    await observed(owner, { threadId: "thread-1", feedbackCursor: cursorOf(thread), headSha: "a1", readiness: ciFailed, candidates: [ciWake] });
    await toggled(owner, { threadId: "thread-1", enabled: false });
    await expect(turn(owner, { ...autoTurn, automatic: { wakeKey: ciWake.key } })).rejects.toThrow();
  });

  async function queueAutomaticTurn() {
    const { owner, thread } = context();
    const { threadId, assistantMessageId } = autoTurn;
    await created(owner, { threadId, branch: "feature", url: "u", number: 7 });
    await observed(owner, { threadId, feedbackCursor: cursorOf(thread), headSha: "a1", readiness: ciFailed, candidates: [ciWake] });
    await turn(owner, { ...autoTurn, automatic: { wakeKey: ciWake.key } });
    return { owner, thread, run: { threadId, assistantMessageId, runId: "run-auto" } };
  }

  it("discards a stopped automatic run's wake when the session omits the run ID", async () => {
    const { owner, thread, run } = await queueAutomaticTurn();
    const { threadId } = run;
    await started(owner, run);
    expect(await handlerOf(stopActiveTurn)(owner, run)).toBe(run.runId);
    expect(await observed(owner, {
      threadId, feedbackCursor: cursorOf(thread), headSha: "a1",
      readiness: { status: "needs_fix", reason: "conflict" }, candidates: [{ kind: "conflict", key: "conflict:a1" }],
    })).toEqual({ action: "queue" });
    await finishedByUser(owner, { threadId });

    const next = userTurn("user-1");
    await turn(owner, next);
    await started(owner, { threadId, runId: "run-user", assistantMessageId: next.assistantMessageId });
    expect(await finishedByUser(owner, { threadId, runId: "run-user" })).toBeNull();
  });

  it("still publishes if the session finishes before the worker reports success", async () => {
    const { owner, thread, run } = await queueAutomaticTurn();
    await started(owner, run);
    await finishedByUser(owner, { threadId: run.threadId, runId: run.runId });
    expect(thread().run).toBeUndefined();

    const result = await finished(owner, { ...autoGrant, runId: run.runId, outcome: "succeeded" });
    expect(result).toMatchObject({ autopilot: { automatic: true } });
    expect(thread().gitLease).toMatchObject({ operationId: "autopilot-run-auto", action: "commit_push" });
  });

  it("does not publish a successful worker result after Stop, even with a pending conflict", async () => {
    const { owner, thread, run } = await queueAutomaticTurn();
    await started(owner, run);
    expect(await handlerOf(stopActiveTurn)(owner, run)).toBe(run.runId);
    expect(await observed(owner, {
      threadId: run.threadId, feedbackCursor: cursorOf(thread), headSha: "a1",
      readiness: { status: "needs_fix", reason: "conflict" },
      candidates: [{ kind: "conflict", key: "conflict:a1" }],
    })).toEqual({ action: "queue" });

    const result = await finished(owner, { ...autoGrant, runId: run.runId, outcome: "succeeded" });
    expect(result).toMatchObject({ autopilot: null });
    expect(thread().gitLease).toBeUndefined();
  });

  it("remembers Stop across worker handover and session cleanup", async () => {
    const { owner, thread, run } = await queueAutomaticTurn();
    await started(owner, run);
    const toRunId = "run-next";
    await handlerOf(handOverRunFromAgentInternal)(owner, { ...autoGrant, fromRunId: run.runId, toRunId });
    expect(await handlerOf(stopActiveTurn)(owner, run)).toBe(toRunId);
    await finishedByUser(owner, { threadId: run.threadId, runId: toRunId });
    expect(thread().run).toBeUndefined();

    const result = await finished(owner, { ...autoGrant, runId: toRunId, outcome: "succeeded" });
    expect(result).toMatchObject({ autopilot: null });
    expect(thread().gitLease).toBeUndefined();
  });

  it("does not publish over another Git operation's lease", async () => {
    const { owner, thread } = await queueAutomaticTurn();
    thread().gitLease = { operationId: "manual", action: "commit", startedAt: Date.now() };
    expect(((await finished(owner, { ...autoGrant, runId: "run-auto", outcome: "succeeded" })) as RunFinishedFromAgent).autopilot).toBeNull();
    expect(thread().gitLease).toMatchObject({ operationId: "manual" });
  });

  it("does not publish or re-wake when an automatic worker reports cancellation", async () => {
    const { owner, thread } = await queueAutomaticTurn();
    expect(((await finished(owner, { ...autoGrant, runId: "run-auto", outcome: "cancelled" })) as RunFinishedFromAgent).autopilot).toBeNull();
    expect(thread().gitLease).toBeUndefined();
  });

  it.each(["finished", "failed"] as const)(
    "hands back a queued wake when the session reconciles a %s run",
    async (outcome) => {
      const { owner, thread } = context();
      await created(owner, { threadId: "thread-1", branch: "feature", url: "u", number: 7 });
      thread().run = { status: "running", runId: "run-user", assistantMessageId: "assistant-1" };
      await observed(owner, {
        threadId: "thread-1",
        feedbackCursor: cursorOf(thread),
        headSha: "a1",
        readiness: ciFailed,
        candidates: [ciWake],
      });
      const followUp =
        outcome === "finished"
          ? await finishedByUser(owner, { threadId: "thread-1", runId: "run-user" })
          : await handlerOf(recordAgentRunIssue)(owner, {
              threadId: "thread-1",
              issue: { runId: "run-user", message: "Failed", occurredAt: Date.now() },
            });
      expect(followUp).toMatchObject({ runId: "run-user", automatic: false });
    },
  );

  it("resets the automatic-turn budget when the user sends a turn", async () => {
    const { owner, thread } = context();
    await created(owner, { threadId: "thread-1", branch: "feature", url: "u", number: 7 });
    Object.assign(thread().autopilot as object, { automaticTurns: 6, needsUser: true });
    await turn(owner, userTurn("user-1"));
    expect(thread().autopilot).toMatchObject({ automaticTurns: 0 });
    expect((thread().autopilot as { needsUser?: boolean }).needsUser).toBeUndefined();
  });

  it("refuses a second turn while another start holds the reservation", async () => {
    const { owner } = context();
    await turn(owner, userTurn("user-1"));
    await expect(turn(owner, userTurn("user-2"))).rejects.toThrow();
    await started(owner, { threadId: "thread-1", runId: "run-1", assistantMessageId: "assistant-for-user-1" });
    await expect(turn(owner, userTurn("user-3"))).rejects.toThrow();
  });

  it("ignores a late start for an automatic turn that already finished, and a stale wake after a toggle", async () => {
    const { owner, thread } = await queueAutomaticTurn();
    expect(((await finished(owner, { ...autoGrant, runId: "run-auto", outcome: "succeeded" })) as RunFinishedFromAgent).autopilot).toMatchObject({ automatic: true });
    await started(owner, { threadId: "thread-1", runId: "run-auto", assistantMessageId: "assistant-auto" });
    expect(thread().run).toBeUndefined();
    await observed(owner, { threadId: "thread-1", feedbackCursor: cursorOf(thread), headSha: "a1", readiness: ciFailed, candidates: [{ kind: "ci", key: "ci:a2" }] });
    thread().gitLease = undefined;
    await toggled(owner, { threadId: "thread-1", enabled: false });
    await toggled(owner, { threadId: "thread-1", enabled: true });
    await expect(turn(owner, { ...autoTurn, userMessage: { messageId: "wake-2", parts: [] }, assistantMessageId: "a2", automatic: { wakeKey: "ci:a2" } }))
      .rejects.toThrow();
  });

  it("retries the same CI head when an earlier launch fails after re-enabling autopilot", async () => {
    const { owner, thread } = context();
    const threadId = "thread-1";
    await created(owner, { threadId, branch: "feature", url: "u", number: 7 });
    const checkCI = () => observed(owner, { threadId, feedbackCursor: cursorOf(thread), headSha: "a1", readiness: ciFailed, candidates: [ciWake] });
    expect(await checkCI()).toMatchObject({ action: "start", wake: ciWake });
    await toggled(owner, { threadId, enabled: false });
    await toggled(owner, { threadId, enabled: true });
    await settled(owner, { threadId, key: ciWake.key, outcome: "failed" });
    expect(await checkCI()).toMatchObject({ action: "start", wake: ciWake });
  });

  async function reclaimedCIWake() {
    const { owner, thread } = context();
    const threadId = "thread-1";
    await created(owner, { threadId, branch: "feature", url: "u", number: 7 });
    const reclaimCI = async () => {
      await toggled(owner, { threadId, enabled: false });
      await toggled(owner, { threadId, enabled: true });
      const decision = await observed(owner, { threadId, feedbackCursor: cursorOf(thread), headSha: "a1", readiness: ciFailed, candidates: [ciWake] });
      expect(decision).toMatchObject({ action: "start", wake: ciWake });
      assert(decision && typeof decision === "object" && "wakeGeneration" in decision);
      assert(typeof decision.wakeGeneration === "number");
      return { threadId, key: ciWake.key, wakeGeneration: decision.wakeGeneration };
    };
    const old = await reclaimCI();
    const current = await reclaimCI();
    return { owner, thread, old, current };
  }

  it("only lets the current launch reserve a reclaimed wake", async () => {
    const { owner, old, current } = await reclaimedCIWake();
    const reserve = (wakeGeneration: number) => turn(owner, { ...autoTurn, automatic: { wakeKey: ciWake.key, wakeGeneration } });
    await expect(reserve(old.wakeGeneration)).rejects.toMatchObject({ data: { code: "AUTOPILOT_WAKE_STALE" } });
    await expect(reserve(current.wakeGeneration)).resolves.toBe(autoTurn.assistantMessageId);
  });

  it.each(["busy", "failed"] as const)("ignores a stale %s result after reclaiming the same wake", async (outcome) => {
    const { owner, thread, old, current } = await reclaimedCIWake();
    const before = thread().autopilot;
    expect(await settled(owner, { ...old, outcome })).toEqual({ idle: false, gitBusy: false });
    expect(thread().autopilot).toEqual(before);
    await settled(owner, { ...current, outcome });
    expect(thread().autopilot).toMatchObject(outcome === "busy" ? { pendingWake: true, handledWakeKeys: [] } : { needsUser: true });
  });

  it("ignores an observation made before a toggle reset the cursor", async () => {
    const { owner, thread } = context();
    await created(owner, { threadId: "thread-1", branch: "feature", url: "u", number: 7 });
    const before = cursorOf(thread);
    (thread().autopilot as { feedbackCursor: string }).feedbackCursor = "2031-01-01T00:00:00.000Z";
    expect(await observed(owner, { threadId: "thread-1", feedbackCursor: before, headSha: "a1", readiness: ciFailed, candidates: [ciWake] }))
      .toEqual({ action: "none" });
  });

  it("keeps a newer turn's reservation when an older run is reconciled late", async () => {
    const { owner, thread } = context();
    await turn(owner, userTurn("user-1"));
    await finishedByUser(owner, { threadId: "thread-1", runId: "run-old" });
    await started(owner, { threadId: "thread-1", runId: "run-new", assistantMessageId: "assistant-for-user-1" });
    expect(thread()).toMatchObject({ run: { status: "running", runId: "run-new" } });
  });

  it("keeps a newer turn's reservation when an older turn starts late", async () => {
    const { owner, thread } = context();
    await turn(owner, userTurn("user-2"));
    await started(owner, { threadId: "thread-1", runId: "run-1", assistantMessageId: "assistant-for-user-1" });
    expect(thread().run).toMatchObject({ status: "queued", assistantMessageId: "assistant-for-user-2" });
  });

  it("still wakes for feedback left while autopilot was off", async () => {
    const { owner, thread } = context();
    await created(owner, { threadId: "thread-1", branch: "feature", url: "u", number: 7 });
    await toggled(owner, { threadId: "thread-1", enabled: false });
    const whileOff = "2020-01-01T00:00:00.000Z";
    (thread().autopilot as { feedbackCursor: string }).feedbackCursor = whileOff;
    await toggled(owner, { threadId: "thread-1", enabled: true });
    expect(cursorOf(thread)).toBe(whileOff);
    expect(await observed(owner, {
      threadId: "thread-1",
      feedbackCursor: whileOff,
      headSha: "a1",
      readiness: { status: "needs_fix", reason: "review" },
      candidates: [{ kind: "review", key: "review:c1" }],
    })).toMatchObject({ action: "start" });
  });

  it("reviews each head once and ignores a verdict for a head that moved on", async () => {
    const { owner, thread } = context();
    await created(owner, { threadId: "thread-1", branch: "feature", url: "u", number: 7 });
    const first = { threadId: "thread-1", headSha: "a1" };
    const second = { threadId: "thread-1", headSha: "b2" };
    const observeHead = (target: typeof first) =>
      observed(owner, { ...target, feedbackCursor: cursorOf(thread), readiness: ciFailed, candidates: [] });
    await observeHead(first);
    const claimedAt = await claim(owner, first);
    expect(claimedAt).not.toBeNull();
    expect(await claim(owner, first)).toBeNull();
    await observeHead(second);
    expect(await claim(owner, second)).not.toBeNull();
    expect(await record(owner, { ...first, claimedAt: claimedAt!, status: "clean", findings: [] })).toBe(false);
    expect(thread().autopilot).toMatchObject({ review: { headSha: "b2", status: "running", attempts: 1 } });
  });

  it("retries a failed claim once and ignores a late response from the earlier attempt", async () => {
    const { owner, thread } = context();
    const target = { threadId: "thread-1", headSha: "a1" };
    await created(owner, { threadId: target.threadId, branch: "feature", url: "u", number: 7 });
    await observed(owner, { ...target, feedbackCursor: cursorOf(thread), readiness: { status: "waiting", reason: "review" }, candidates: [] });
    const first = { ...target, claimedAt: (await claim(owner, target))!, findings: [] };
    expect(await record(owner, { ...first, status: "failed" })).toBe(true);
    expect(thread().autopilot).toMatchObject({ review: { status: "failed", attempts: 1 } });
    const second = { ...first, claimedAt: (await claim(owner, target))! };
    expect(await record(owner, { ...first, status: "clean" })).toBe(false);
    expect(await record(owner, { ...second, status: "failed" })).toBe(true);
    expect(await claim(owner, target)).toBeNull();
    expect(thread().autopilot).toMatchObject({ needsUser: true, readiness: { status: "review_failed" }, review: { status: "failed", attempts: 2 } });

    await toggled(owner, { threadId: "thread-1", enabled: false });
    await toggled(owner, { threadId: "thread-1", enabled: true });
    expect(await claim(owner, target)).not.toBeNull();
  });
});
