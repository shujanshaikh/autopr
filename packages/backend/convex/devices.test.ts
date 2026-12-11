import { afterEach, assert, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { DOCK_HEARTBEAT_MS, DOCK_OFFLINE_AFTER_MS, dockSandboxId, PAIRING_TTL_MS } from "@autopr/shared/dock";

import { approvePairing, findPairing, finishPairing, list, pairingStatus, rename, revoke, startPairing } from "./devices";
import {
  cancelCall,
  checkPresenceInternal,
  claim,
  deviceConnection,
  emit,
  endWaitInternal,
  finish,
  goodbye,
  heartbeat,
  hello,
  inbox,
  purgeInternal,
  readCall,
  retryWakesInternal,
  sendCall,
  waitForDevice,
} from "./dock";
import { fakeDb, handlerOf } from "./lib/fakeDb.test-helper";
import { AUTOPR_SERVER_ISSUER, AUTOPR_SERVER_SUBJECT } from "./lib/serverIdentity";
import { moveToCloud, reserveWorktreeInternal } from "./threads";

const token = "a".repeat(64);
const machine = { hostname: "build-1", platform: "linux" as const, arch: "x64" };
const server = { subject: AUTOPR_SERVER_SUBJECT, issuer: AUTOPR_SERVER_ISSUER };
const owner = { subject: "owner", issuer: "https://api.workos.com/" };

function world(seed: Parameters<typeof fakeDb>[0] = {}) {
  const { db, rows } = fakeDb(seed);
  const scheduled: Array<{ delay: number; args: unknown }> = [];
  const as = (identity: { subject: string; issuer: string } | null) => ({
    db,
    auth: { getUserIdentity: async () => identity },
    scheduler: { runAfter: async (delay: number, _ref: unknown, args: unknown) => void scheduled.push({ delay, args }) },
  });
  return { rows, scheduled, user: as(owner), other: as({ ...owner, subject: "other" }), server: as(server), dock: as(null) };
}

const greeting = (sessionId: string) => ({
  token, sessionId, protocol: 1, version: "1", machine, worktreesDir: "/home/me/.autopr/worktrees", folders: ["/src"], repositories: [],
});

async function paired() {
  const now = Date.now();
  const at = world({
    threads: [{ threadId: "thread-1", projectId: "project-1", authorId: "owner", title: "Work", createdAt: now, updatedAt: now }],
  });
  const code = await startPair(at);
  await handlerOf(approvePairing)(at.server, { authorId: "owner", accountLabel: "me@example.com", code, name: "Build box" });
  const device = await handlerOf(finishPairing)(at.dock, { token, accept: true }) as { deviceId: string } | null;
  assert(device);
  at.rows("threads")[0]!.deviceId = device.deviceId;
  return { ...at, deviceId: device.deviceId, sandboxId: dockSandboxId(device.deviceId, "thread-1") };
}

async function online() {
  const at = await paired();
  await handlerOf(hello)(at.dock, greeting("session-1"));
  return at;
}

const session = { token, sessionId: "session-1" };
const bytes = (text: string) => new TextEncoder().encode(text).buffer as ArrayBuffer;
interface Read { status: string; result?: string; chunks: Array<{ seq: number }> }

const startPair = async (at: ReturnType<typeof world>, from = token) =>
  (await handlerOf(startPairing)(at.dock, { token: from, machine }) as { code: string }).code;
const sendTo = async (at: { server: unknown; sandboxId: string }, timeoutMs = 1_000, input: ArrayBuffer[] = [], callId: string = crypto.randomUUID()) => {
  await handlerOf(sendCall)(at.server, { callId, sandboxId: at.sandboxId, op: "{}", input, timeoutMs });
  return { callId };
};
const readFrom = async (at: { server: unknown }, callId: string, after = -1) =>
  await handlerOf(readCall)(at.server, { callId, after }) as Read | null;
const code = (error: unknown) => (error as { data?: { code?: string } }).data?.code;

beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

describe("pairing a device", () => {
  it("pairs only after a server-verified approval and the terminal's own confirmation", async () => {
    const at = world();
    const pairingCode = await startPair(at);
    expect(await handlerOf(findPairing)(at.user, { code: pairingCode.toLowerCase() })).toEqual({ machine, approved: false });

    const approval = { authorId: "owner", accountLabel: "me@example.com", code: pairingCode, name: "Build box" };
    await expect(handlerOf(approvePairing)(at.user, approval)).rejects.toSatisfy((error) => code(error) === "UNAUTHORIZED");
    await handlerOf(approvePairing)(at.server, approval);
    expect(at.rows("devices")).toHaveLength(0);
    expect(await handlerOf(pairingStatus)(at.dock, { token })).toEqual({ status: "approved", accountLabel: "me@example.com", name: "Build box" });

    await handlerOf(finishPairing)(at.dock, { token, accept: true });
    expect(await handlerOf(list)(at.user, {})).toMatchObject([{ name: "Build box", online: false }]);
    expect(await handlerOf(list)(at.other, {})).toEqual([]);
    expect(JSON.stringify(at.rows("devices"))).not.toContain(token);
  });

  it("pairs nothing when the terminal declines or the code expired", async () => {
    const at = world();
    const started = await startPair(at);
    const approval = { authorId: "owner", accountLabel: "me@example.com", code: started, name: "Build box" };
    await handlerOf(approvePairing)(at.server, approval);
    expect(await handlerOf(finishPairing)(at.dock, { token, accept: false })).toBeNull();
    expect(at.rows("devices")).toHaveLength(0);

    const again = await startPair(at);
    vi.setSystemTime(Date.now() + PAIRING_TTL_MS + 1);
    await expect(handlerOf(approvePairing)(at.server, { ...approval, code: again })).rejects.toSatisfy((error) => code(error) === "PAIRING_CODE_INVALID");
  });

  it("lets only the owner rename and revoke", async () => {
    const at = await online();
    await expect(handlerOf(rename)(at.other, { deviceId: at.deviceId, name: "Mine" })).rejects.toSatisfy((error) => code(error) === "DEVICE_NOT_FOUND");
    await handlerOf(rename)(at.user, { deviceId: at.deviceId, name: " Studio " });
    expect(await handlerOf(list)(at.user, {})).toMatchObject([{ name: "Studio", online: true }]);
    await handlerOf(revoke)(at.user, { deviceId: at.deviceId });
    expect(await handlerOf(list)(at.user, {})).toEqual([]);
    expect(await handlerOf(inbox)(at.dock, session)).toEqual({ status: "ended", revoked: true });
    expect(await handlerOf(hello)(at.dock, greeting("session-2"))).toEqual({ status: "unpaired" });
  });
});

describe("the dock relay", () => {
  it("carries a command, its input and its output once", async () => {
    const at = await online();
    const { callId } = await sendTo(at, 1_000, [bytes("in")]);
    expect(await handlerOf(inbox)(at.dock, session)).toMatchObject({ open: [callId], cancelled: [] });
    const claimed = await handlerOf(claim)(at.dock, { ...session, callId }) as { op: string; input: ArrayBuffer[] } | null;
    expect([claimed!.op, new TextDecoder().decode(claimed!.input[0])]).toEqual(["{}", "in"]);
    expect(at.rows("deviceCalls")[0]).toMatchObject({ status: "running", op: "" });
    expect(await handlerOf(claim)(at.dock, { ...session, callId })).toBeNull();

    const first = { seq: 0, stream: "stdout" as const, data: bytes("a") };
    await handlerOf(emit)(at.dock, { ...session, callId, chunks: [first] });
    await handlerOf(emit)(at.dock, { ...session, callId, chunks: [first] });
    await handlerOf(finish)(at.dock, { ...session, callId, chunks: [{ seq: 1, stream: "stderr", data: bytes("b") }], result: "1" });
    const state = await readFrom(at, callId);
    expect(state).toMatchObject({ status: "done", result: "1", online: true, more: false });
    expect(state!.chunks.map((chunk) => chunk.seq)).toEqual([0, 1]);
    expect((await readFrom(at, callId, 0))!.chunks.map((chunk) => chunk.seq)).toEqual([1]);
  });

  it("runs a call once however often it is sent, and never after the caller gave up", async () => {
    const at = await online();
    const { callId } = await sendTo(at, 1_000, [bytes("in")]);
    await sendTo(at, 1_000, [bytes("in")], callId);
    expect([at.rows("deviceCalls").length, at.rows("deviceCallChunks").length]).toEqual([1, 1]);
    vi.setSystemTime(at.rows("deviceCalls")[0]!.expiresAt as number);
    expect(await handlerOf(claim)(at.dock, { ...session, callId })).toBeNull();
    expect(await readFrom(at, callId)).toMatchObject({ status: "done", error: { code: "cancelled" } });
    expect(await handlerOf(inbox)(at.dock, session)).toMatchObject({ open: [] });
  });

  it("remembers a finished call long enough to ignore a late copy of it", async () => {
    const at = await online();
    const { callId } = await sendTo(at);
    await handlerOf(claim)(at.dock, { ...session, callId });
    await handlerOf(finish)(at.dock, { ...session, callId, chunks: [], result: "1" });
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await handlerOf(hello)(at.dock, greeting("session-2"));
    expect(await readFrom(at, callId)).toMatchObject({ status: "done", result: "1" });
    await handlerOf(purgeInternal)(at.dock, {});
    await sendTo(at, 1_000, [], callId);
    expect(await handlerOf(inbox)(at.dock, { token, sessionId: "session-2" })).toMatchObject({ open: [] });
  });

  it("does not start a call that was cancelled before it arrived", async () => {
    const at = await online();
    await handlerOf(cancelCall)(at.server, { callId: "late" });
    await sendTo(at, 1_000, [], "late");
    expect(await handlerOf(inbox)(at.dock, session)).toMatchObject({ open: [] });
    expect(await readFrom(at, "late")).toMatchObject({ status: "done", error: { code: "cancelled" } });
  });

  it("refuses everyone but the server, and threads that are not on the device", async () => {
    const at = await online();
    const call = { callId: "call-1", sandboxId: at.sandboxId, op: "{}", input: [], timeoutMs: 1_000 };
    await expect(handlerOf(sendCall)(at.user, call)).rejects.toSatisfy((error) => code(error) === "UNAUTHORIZED");
    await expect(handlerOf(readCall)(at.user, { callId: "call", after: -1 })).rejects.toSatisfy((error) => code(error) === "UNAUTHORIZED");
    expect(await handlerOf(deviceConnection)(at.server, { sandboxId: at.sandboxId })).toEqual({
      name: "Build box", online: true, home: "/home/me/.autopr/worktrees/thread-1",
    });
    at.rows("threads")[0]!.deviceId = undefined;
    await expect(handlerOf(sendCall)(at.server, call)).rejects.toSatisfy((error) => code(error) === "DEVICE_NOT_FOUND");
    at.rows("threads")[0]!.deviceId = at.deviceId;
    at.rows("threads")[0]!.authorId = "other";
    expect(await handlerOf(deviceConnection)(at.server, { sandboxId: at.sandboxId })).toBeNull();
  });

  it("drops an unclaimed call at once and tells the dock to stop a running one", async () => {
    const at = await online();
    const waiting = await sendTo(at);
    await handlerOf(cancelCall)(at.server, waiting);
    expect(await readFrom(at, waiting.callId)).toMatchObject({ status: "done", error: { code: "cancelled" } });
    const running = await sendTo(at);
    await handlerOf(claim)(at.dock, { ...session, ...running });
    await handlerOf(cancelCall)(at.server, running);
    expect(await handlerOf(inbox)(at.dock, session)).toMatchObject({ open: [], cancelled: [running.callId] });
  });

  it("finds cancellations even with many running calls", async () => {
    const at = await online();
    const calls: Array<{ callId: string }> = [];
    for (let index = 0; index < 70; index++) {
      const call = await sendTo(at);
      await handlerOf(claim)(at.dock, { ...session, ...call });
      calls.push(call);
    }
    await handlerOf(cancelCall)(at.server, calls[69]!);
    expect(await handlerOf(inbox)(at.dock, session)).toMatchObject({ cancelled: [calls[69]!.callId] });
  });

  it("never hands a backlog to a replacement session, even beyond the first inbox page", async () => {
    const at = await online();
    await Promise.all(Array.from({ length: 69 }, () => sendTo(at)));
    const last = await sendTo(at);
    const replacement = { token, sessionId: "session-2" };
    await handlerOf(hello)(at.dock, greeting(replacement.sessionId));
    expect(await handlerOf(inbox)(at.dock, replacement)).toMatchObject({ open: [], cancelled: [] });
    expect(await handlerOf(claim)(at.dock, { ...replacement, ...last })).toBeNull();
    expect(await readFrom(at, last.callId)).toMatchObject({ status: "done", error: { code: "lost" } });
    await handlerOf(hello)(at.dock, greeting(session.sessionId));
    expect(await handlerOf(claim)(at.dock, { ...session, ...last })).toBeNull();
    const fresh = await sendTo(at);
    expect(await handlerOf(inbox)(at.dock, session)).toMatchObject({ open: [fresh.callId] });
  });

  it("refuses input that claiming would cut off", async () => {
    const at = await online();
    const input = (chunks: number) => Array.from({ length: chunks }, () => bytes("in"));
    await expect(sendTo(at, 1_000, input(17))).rejects.toSatisfy((error) => code(error) === "DEVICE_INPUT_TOO_LARGE");
    const { callId } = await sendTo(at, 1_000, input(16));
    expect((await handlerOf(claim)(at.dock, { ...session, callId }) as { input: ArrayBuffer[] }).input).toHaveLength(16);
  });

  it("fails a call whose answer does not fit in its row, instead of leaving it running", async () => {
    const at = await online();
    const { callId } = await sendTo(at);
    await handlerOf(claim)(at.dock, { ...session, callId });
    await handlerOf(finish)(at.dock, { ...session, callId, chunks: [], result: "x".repeat(1024 * 1024) });
    const state = await readFrom(at, callId);
    expect(state).toMatchObject({ status: "done", error: { code: "failed" } });
    expect(state!.result).toBeUndefined();
  });

  it("loses running calls when the dock restarts, and locks the old session out", async () => {
    const at = await online();
    const { callId } = await sendTo(at);
    await handlerOf(claim)(at.dock, { ...session, callId });
    await handlerOf(hello)(at.dock, greeting("session-2"));
    expect(await readFrom(at, callId)).toMatchObject({ status: "done", error: { code: "lost" } });
    await expect(handlerOf(finish)(at.dock, { ...session, callId, chunks: [], result: "1" })).rejects.toSatisfy((error) => code(error) === "DOCK_SESSION_ENDED");
    expect(await handlerOf(inbox)(at.dock, session)).toEqual({ status: "ended", revoked: false });
  });

  it("goes offline after silence, keeps the running call, and wakes the waiting run on the next heartbeat", async () => {
    const at = await online();
    const { callId } = await sendTo(at, 600_000);
    await handlerOf(claim)(at.dock, { ...session, callId });
    const wait = { sandboxId: at.sandboxId, runId: "run-1", url: "https://trigger.invalid/wait" };
    expect(await handlerOf(waitForDevice)(at.server, wait)).toBe(false);

    const presence = { deviceId: at.deviceId, sessionId: "session-1" };
    vi.setSystemTime(Date.now() + DOCK_HEARTBEAT_MS);
    await handlerOf(checkPresenceInternal)(at.dock, presence);
    expect(at.rows("devices")[0]).toMatchObject({ online: true });
    vi.setSystemTime(Date.now() + DOCK_OFFLINE_AFTER_MS);
    await handlerOf(checkPresenceInternal)(at.dock, presence);
    expect(await readFrom(at, callId)).toMatchObject({ status: "running", online: false });
    await expect(sendTo(at)).rejects.toSatisfy((error) => code(error) === "DEVICE_OFFLINE");

    expect(await handlerOf(waitForDevice)(at.server, wait)).toBe(true);
    at.scheduled.length = 0;
    await handlerOf(heartbeat)(at.dock, session);
    const woken = { runId: "run-1", url: wait.url };
    expect(at.scheduled.map(({ args }) => args)).toContainEqual(woken);
    at.scheduled.length = 0;
    await handlerOf(retryWakesInternal)(at.dock, {});
    expect(at.scheduled.map(({ args }) => args)).toEqual([woken]);
    await handlerOf(endWaitInternal)(at.dock, woken);
    await handlerOf(retryWakesInternal)(at.dock, {});
    expect(at.scheduled).toHaveLength(1);
    await handlerOf(finish)(at.dock, { ...session, callId, chunks: [], result: "1" });
    expect(await readFrom(at, callId)).toMatchObject({ status: "done", result: "1", online: true });
  });

  it("keeps trying to wake a run whose device was revoked, but not one that is only offline", async () => {
    const at = await online();
    await handlerOf(goodbye)(at.dock, session);
    await handlerOf(waitForDevice)(at.server, { sandboxId: at.sandboxId, runId: "run-1", url: "https://trigger.invalid/wait" });
    at.scheduled.length = 0;
    await handlerOf(retryWakesInternal)(at.dock, {});
    expect(at.scheduled).toHaveLength(0);
    await handlerOf(revoke)(at.user, { deviceId: at.deviceId });
    at.scheduled.length = 0;
    await handlerOf(retryWakesInternal)(at.dock, {});
    expect(at.scheduled).toHaveLength(1);
  });

  it("purges finished calls with their output, and expired codes", async () => {
    const at = await online();
    const { callId } = await sendTo(at, 1_000, [bytes("in")]);
    await handlerOf(startPairing)(at.dock, { token: "b".repeat(64), machine });
    await handlerOf(goodbye)(at.dock, session);
    await handlerOf(purgeInternal)(at.dock, {});
    expect(at.rows("deviceCalls")).toHaveLength(1);
    vi.setSystemTime(Date.now() + 16 * 60_000);
    await handlerOf(purgeInternal)(at.dock, {});
    expect(await readFrom(at, callId)).toBeNull();
    expect([at.rows("deviceCalls"), at.rows("deviceCallChunks"), at.rows("devicePairings")]).toEqual([[], [], []]);
  });
});

describe("the purge", () => {
  const expired = (index: number, result?: string) => ({ callId: `call-${index}`, deviceId: "device", op: "", status: "done", result, expiresAt: 1 });

  it("keeps going until every expired pairing code is gone", async () => {
    const at = world({ devicePairings: Array.from({ length: 250 }, (_, index) => ({ code: `${index}`, tokenHash: `${index}`, machine, expiresAt: 1 })) });
    let runs = 0;
    do {
      at.scheduled.length = 0;
      await handlerOf(purgeInternal)(at.dock, {});
      runs++;
    } while (at.scheduled.length > 0);
    expect([runs, at.rows("devicePairings").length]).toEqual([3, 0]);
  });

  it("clears many small chunks in one run", async () => {
    const at = world({
      deviceCalls: [expired(0)],
      deviceCallChunks: Array.from({ length: 500 }, (_, seq) => ({ callId: "call-0", direction: "out", seq, data: bytes("a") })),
    });
    await handlerOf(purgeInternal)(at.dock, {});
    expect([at.rows("deviceCalls").length, at.rows("deviceCallChunks").length, at.scheduled.length]).toEqual([0, 0, 0]);
  });

  it("stops a run before large answers pass the read limit, and continues in the next", async () => {
    const at = world({ deviceCalls: Array.from({ length: 20 }, (_, index) => expired(index, "x".repeat(900 * 1024))) });
    await handlerOf(purgeInternal)(at.dock, {});
    expect([at.rows("deviceCalls").length, at.scheduled.length]).toEqual([16, 1]);
  });
});

describe("moving a thread", () => {
  it("continues an idle thread on the cloud and refuses while it works", async () => {
    const at = await online();
    const thread = at.rows("threads")[0]!;
    Object.assign(thread, { sandboxId: at.sandboxId, worktreeStatus: "ready", headSha: "abc", run: { status: "running", runId: "run-1", assistantMessageId: "m" } });
    await expect(handlerOf(moveToCloud)(at.user, { threadId: "thread-1" })).rejects.toSatisfy((error) => code(error) === "THREAD_IS_RUNNING");
    thread.run = undefined;
    thread.gitStatus = { kind: "uncommitted" };
    await expect(handlerOf(moveToCloud)(at.other, { threadId: "thread-1" })).rejects.toSatisfy((error) => code(error) === "UNAUTHORIZED");
    await handlerOf(moveToCloud)(at.user, { threadId: "thread-1" });
    expect(thread).toMatchObject({ deviceId: undefined, gitStatus: undefined, sandboxId: undefined, worktreeStatus: "pending", headSha: "abc" });
  });

  it("does not put a thread back on the device when a move overtakes its setup", async () => {
    const at = await online();
    await handlerOf(moveToCloud)(at.user, { threadId: "thread-1" });
    const reserve = { authorId: "owner", threadId: "thread-1", baseBranch: "main", featureBranch: "autopr/work", attemptId: "attempt-1" };
    expect(await handlerOf(reserveWorktreeInternal)(at.server, { ...reserve, deviceId: at.deviceId })).toEqual({ acquired: false });
    expect(await handlerOf(reserveWorktreeInternal)(at.server, reserve)).toMatchObject({ acquired: true });
  });
});
