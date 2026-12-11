import { DOCK_OFFLINE_AFTER_MS, DOCK_OFFLINE_WAIT_MS, DOCK_PROTOCOL, dockSandboxId } from "@autopr/shared/dock";
import { getConvexSize, getDocumentSize, type Infer, v } from "convex/values";
import { Clock, Effect } from "effect";

import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { type DatabaseReader, internalAction, internalMutation, internalQuery, mutation, query } from "./_generated/server";
import {
  deviceCallStatusValidator,
  deviceForSandbox,
  deviceOffline,
  deviceThreadHome,
  dockErrorValidator,
  dockMachineValidator,
  dockRepositoryValidator,
  dockStreamValidator,
  findDevice,
  findDeviceByToken,
  requireOwnedDevice,
} from "./lib/device";
import { ClientError } from "./lib/errors";
import { dbRead, dbWrite, runMutationHandler, runQueryHandler, withMutationCtx } from "./lib/functions";
import { requireServer } from "./lib/serverIdentity";

const CALL_GRACE_MS = 2 * 60_000;
const FINISHED_CALL_TTL_MS = 15 * 60_000;
const READ_CHUNKS = 16;
const MAX_RESULT_BYTES = 1024 * 1024 - 16 * 1024;
const PURGE_BYTES = 4 * 1024 * 1024;
const PURGE_ROW_BYTES = 4 * 1024;
const PURGE_CHUNKS = 8;
const PURGE_ROWS = 100;
const MAX_INBOX_CALLS = 64;
const MAX_FOLDERS = 100;
const MAX_REPOSITORIES = 500;

const sessionArgs = { token: v.string(), sessionId: v.string() };
const callArgs = { ...sessionArgs, callId: v.string() };
const outputChunkValidator = v.object({ seq: v.number(), stream: v.optional(dockStreamValidator), data: v.bytes() });

const findCall = (callId: string) =>
  dbRead((db) => db.query("deviceCalls").withIndex("by_call_id", (q) => q.eq("callId", callId)).unique());

const callsWithStatus = (db: DatabaseReader, deviceId: string, status: Doc<"deviceCalls">["status"]) =>
  db.query("deviceCalls").withIndex("by_device_status", (q) => q.eq("deviceId", deviceId).eq("status", status));

const openCalls = (deviceId: string) => dbRead((db) => callsWithStatus(db, deviceId, "open").take(MAX_INBOX_CALLS));

const runningCalls = (deviceId: string) => dbRead((db) => callsWithStatus(db, deviceId, "running").collect());

const presenceOf = (deviceId: string) =>
  dbRead((db) => db.query("devicePresence").withIndex("by_device_id", (q) => q.eq("deviceId", deviceId)).unique());

const requireSession = Effect.fnUntraced(function* (args: { token: string; sessionId: string }) {
  const device = yield* findDeviceByToken(args.token);
  if (!device || device.sessionId !== args.sessionId) return yield* new ClientError({ code: "DOCK_SESSION_ENDED" });
  return device;
});

const neverStarted = Effect.map(Clock.currentTimeMillis, (now) => ({
  status: "done" as const,
  error: { code: "cancelled" as const, message: "Cancelled before it started." },
  expiresAt: now + FINISHED_CALL_TTL_MS,
}));

const loseCalls = Effect.fnUntraced(function* (deviceId: string, message: string) {
  const expiresAt = (yield* Clock.currentTimeMillis) + FINISHED_CALL_TTL_MS;
  for (const call of [...(yield* openCalls(deviceId)), ...(yield* runningCalls(deviceId))]) {
    yield* dbWrite((db) => db.patch(call._id, { status: "done", error: { code: "lost", message }, expiresAt }));
  }
});

export const disconnectDevice = Effect.fnUntraced(function* (device: Doc<"devices">, message: string) {
  yield* loseCalls(device.deviceId, message);
  const presence = yield* presenceOf(device.deviceId);
  if (presence) yield* dbWrite((db) => db.delete(presence._id));
  yield* dbWrite((db) => db.patch(device._id, {
    online: false,
    sessionId: undefined,
    ...(presence ? { lastConnectedAt: presence.lastSeenAt } : {}),
  }));
});

const wakeRun = ({ runId, url }: Doc<"deviceWaits">) =>
  withMutationCtx((ctx): Promise<unknown> => ctx.scheduler.runAfter(0, internal.dock.wakeRunInternal, { runId, url }));

const waitOf = (runId: string) =>
  dbRead((db) => db.query("deviceWaits").withIndex("by_run_id", (q) => q.eq("runId", runId)).unique());

export const wakeWaitingRuns = Effect.fnUntraced(function* (deviceId: string) {
  const waits = yield* dbRead((db) => db.query("deviceWaits").withIndex("by_device_id", (q) => q.eq("deviceId", deviceId)).collect());
  yield* Effect.forEach(waits, wakeRun, { discard: true });
});

const connectDevice = Effect.fnUntraced(function* (device: Doc<"devices">, sessionId: string, patch: Partial<Doc<"devices">> = {}) {
  const now = yield* Clock.currentTimeMillis;
  const presence = yield* presenceOf(device.deviceId);
  if (presence) yield* dbWrite((db) => db.patch(presence._id, { sessionId, lastSeenAt: now }));
  else yield* dbWrite((db) => db.insert("devicePresence", { deviceId: device.deviceId, sessionId, lastSeenAt: now }));
  if (device.online && device.sessionId === sessionId) return;
  yield* dbWrite((db) => db.patch(device._id, { ...patch, sessionId, online: true, lastConnectedAt: now }));
  yield* withMutationCtx((ctx): Promise<unknown> =>
    ctx.scheduler.runAfter(DOCK_OFFLINE_AFTER_MS, internal.dock.checkPresenceInternal, { deviceId: device.deviceId, sessionId }));
  yield* wakeWaitingRuns(device.deviceId);
});

export const hello = mutation({
  args: {
    ...sessionArgs,
    protocol: v.number(),
    version: v.string(),
    machine: dockMachineValidator,
    worktreesDir: v.string(),
    folders: v.array(v.string()),
    repositories: v.array(dockRepositoryValidator),
  },
  returns: v.union(
    v.object({ status: v.literal("unpaired") }),
    v.object({ status: v.literal("outdated") }),
    v.object({ status: v.literal("ready"), name: v.string(), accountLabel: v.string() }),
  ),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const device = yield* findDeviceByToken(args.token);
    if (!device) return { status: "unpaired" as const };
    if (args.protocol !== DOCK_PROTOCOL) return { status: "outdated" as const };
    if (device.sessionId !== args.sessionId) yield* loseCalls(device.deviceId, "The dock on this device restarted.");
    yield* connectDevice(device, args.sessionId, {
      version: args.version,
      machine: args.machine,
      worktreesDir: args.worktreesDir,
      folders: args.folders.slice(0, MAX_FOLDERS),
      repositories: args.repositories.slice(0, MAX_REPOSITORIES),
    });
    return { status: "ready" as const, name: device.name, accountLabel: device.accountLabel };
  })),
});

export const heartbeat = mutation({
  args: sessionArgs,
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    yield* connectDevice(yield* requireSession(args), args.sessionId);
    return null;
  })),
});

export const goodbye = mutation({
  args: sessionArgs,
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    yield* disconnectDevice(yield* requireSession(args), "The dock on this device stopped.");
    return null;
  })),
});

export const checkPresenceInternal = internalMutation({
  args: { deviceId: v.string(), sessionId: v.string() },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const device = yield* findDevice(args.deviceId);
    if (!device?.online || device.sessionId !== args.sessionId) return null;
    const lastSeenAt = (yield* presenceOf(args.deviceId))?.lastSeenAt ?? 0;
    const silentFor = (yield* Clock.currentTimeMillis) - lastSeenAt;
    if (silentFor >= DOCK_OFFLINE_AFTER_MS) {
      yield* dbWrite((db) => db.patch(device._id, { online: false, ...(lastSeenAt ? { lastConnectedAt: lastSeenAt } : {}) }));
      return null;
    }
    yield* withMutationCtx((ctx): Promise<unknown> =>
      ctx.scheduler.runAfter(DOCK_OFFLINE_AFTER_MS - silentFor, internal.dock.checkPresenceInternal, args));
    return null;
  })),
});

export const inbox = query({
  args: sessionArgs,
  returns: v.union(
    v.object({ status: v.literal("ended"), revoked: v.boolean() }),
    v.object({ status: v.literal("ready"), name: v.string(), open: v.array(v.string()), cancelled: v.array(v.string()) }),
  ),
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const device = yield* findDeviceByToken(args.token);
    if (!device || device.sessionId !== args.sessionId) return { status: "ended" as const, revoked: !device };
    const open = yield* openCalls(device.deviceId);
    const running = yield* runningCalls(device.deviceId);
    return {
      status: "ready" as const,
      name: device.name,
      open: open.map((call) => call.callId),
      cancelled: running.filter((call) => call.cancelled).map((call) => call.callId),
    };
  })),
});

const requireSessionCall = Effect.fnUntraced(function* (args: { token: string; sessionId: string; callId: string }) {
  const device = yield* requireSession(args);
  const call = yield* findCall(args.callId);
  return call?.deviceId === device.deviceId ? call : null;
});

const chunksOf = (callId: string, direction: "in" | "out", after: number, limit: number) =>
  dbRead((db) => db.query("deviceCallChunks")
    .withIndex("by_call", (q) => q.eq("callId", callId).eq("direction", direction).gt("seq", after))
    .take(limit));

export const claim = mutation({
  args: callArgs,
  returns: v.union(v.null(), v.object({ op: v.string(), input: v.array(v.bytes()) })),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const call = yield* requireSessionCall(args);
    if (call?.status !== "open") return null;
    if (call.expiresAt <= (yield* Clock.currentTimeMillis)) {
      const ended = yield* neverStarted;
      yield* dbWrite((db) => db.patch(call._id, ended));
      return null;
    }
    const { op } = call;
    yield* dbWrite((db) => db.patch(call._id, { status: "running", op: "" }));
    const input = yield* chunksOf(call.callId, "in", -1, READ_CHUNKS);
    return { op, input: input.map((chunk) => chunk.data) };
  })),
});

const storeOutput = Effect.fnUntraced(function* (callId: string, chunks: ReadonlyArray<Infer<typeof outputChunkValidator>>) {
  for (const chunk of chunks) {
    const stored = yield* chunksOf(callId, "out", chunk.seq - 1, 1);
    if (stored[0]?.seq === chunk.seq) continue;
    yield* dbWrite((db) => db.insert("deviceCallChunks", { callId, direction: "out", ...chunk }));
  }
});

export const emit = mutation({
  args: { ...callArgs, chunks: v.array(outputChunkValidator) },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const call = yield* requireSessionCall(args);
    if (call?.status === "running") yield* storeOutput(call.callId, args.chunks);
    return null;
  })),
});

export const finish = mutation({
  args: {
    ...callArgs,
    chunks: v.array(outputChunkValidator),
    result: v.optional(v.string()),
    error: v.optional(dockErrorValidator),
  },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const call = yield* requireSessionCall(args);
    if (call?.status !== "running") return null;
    yield* storeOutput(call.callId, args.chunks);
    const expiresAt = (yield* Clock.currentTimeMillis) + FINISHED_CALL_TTL_MS;
    const answer = getConvexSize(args.result) > MAX_RESULT_BYTES
      ? { error: { code: "failed" as const, message: "The answer is larger than the 1 MB a device can send back. Ask for less at once." } }
      : { result: args.result, error: args.error };
    yield* dbWrite((db) => db.patch(call._id, { status: "done", ...answer, expiresAt }));
    return null;
  })),
});

export const threadDeviceInternal = internalQuery({
  args: { authorId: v.string(), threadId: v.string(), deviceId: v.string() },
  returns: v.object({ sandboxId: v.string(), home: v.string() }),
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const device = yield* requireOwnedDevice(args.deviceId, args.authorId);
    if (!device.online) return yield* deviceOffline(device);
    return { sandboxId: dockSandboxId(device.deviceId, args.threadId), home: deviceThreadHome(device, args.threadId) };
  })),
});

const connectionArgs = { sandboxId: v.string() };
const connectionValidator = v.union(v.null(), v.object({ name: v.string(), online: v.boolean(), home: v.string() }));

const connection = Effect.fnUntraced(function* (args: { sandboxId: string }) {
  const target = yield* deviceForSandbox(args.sandboxId);
  if (!target) return null;
  const { device, thread } = target;
  return { name: device.name, online: device.online, home: deviceThreadHome(device, thread.threadId) };
});

const sendArgs = { callId: v.string(), sandboxId: v.string(), op: v.string(), input: v.array(v.bytes()), timeoutMs: v.number() };

const send = Effect.fnUntraced(function* (args: { callId: string; sandboxId: string; op: string; input: ArrayBuffer[]; timeoutMs: number }) {
  const { callId } = args;
  if (args.input.length > READ_CHUNKS) return yield* new ClientError({ code: "DEVICE_INPUT_TOO_LARGE", message: "The input is larger than the 8 MB a device accepts at once." });
  if (yield* findCall(callId)) return null;
  const target = yield* deviceForSandbox(args.sandboxId);
  if (!target) return yield* new ClientError({ code: "DEVICE_NOT_FOUND", message: "This thread's device is no longer paired. Choose Continue on cloud in the thread menu." });
  const { device } = target;
  if (!device.online) return yield* deviceOffline(device);
  const expiresAt = (yield* Clock.currentTimeMillis) + args.timeoutMs + CALL_GRACE_MS;
  yield* dbWrite((db) => db.insert("deviceCalls", { callId, deviceId: device.deviceId, op: args.op, status: "open", expiresAt }));
  for (const [seq, data] of args.input.entries()) {
    yield* dbWrite((db) => db.insert("deviceCallChunks", { callId, direction: "in", seq, data }));
  }
  return null;
});

const readArgs = { callId: v.string(), after: v.number() };
const readValidator = v.union(v.null(), v.object({
  status: deviceCallStatusValidator,
  online: v.boolean(),
  chunks: v.array(outputChunkValidator),
  more: v.boolean(),
  result: v.optional(v.string()),
  error: v.optional(dockErrorValidator),
}));

const read = Effect.fnUntraced(function* (args: { callId: string; after: number }) {
  const call = yield* findCall(args.callId);
  if (!call) return null;
  const device = yield* findDevice(call.deviceId);
  const chunks = yield* chunksOf(call.callId, "out", args.after, READ_CHUNKS);
  return {
    status: call.status,
    online: device?.online ?? false,
    chunks: chunks.map(({ seq, stream, data }) => ({ seq, stream, data })),
    more: chunks.length === READ_CHUNKS,
    result: call.result,
    error: call.error,
  };
});

const cancelArgs = { callId: v.string() };

const cancel = Effect.fnUntraced(function* (args: { callId: string }) {
  const call = yield* findCall(args.callId);
  if (!call) {
    const ended = yield* neverStarted;
    yield* dbWrite((db) => db.insert("deviceCalls", { callId: args.callId, deviceId: "", op: "", ...ended }));
  } else if (call.status === "open") {
    const ended = yield* neverStarted;
    yield* dbWrite((db) => db.patch(call._id, ended));
  } else if (call.status === "running") {
    yield* dbWrite((db) => db.patch(call._id, { cancelled: true }));
  }
  return null;
});

export const deviceConnection = query({
  args: connectionArgs,
  returns: connectionValidator,
  handler: (ctx, args) => runQueryHandler(ctx, Effect.andThen(requireServer, connection(args))),
});

export const deviceConnectionInternal = internalQuery({
  args: connectionArgs,
  returns: connectionValidator,
  handler: (ctx, args) => runQueryHandler(ctx, connection(args)),
});

export const sendCall = mutation({
  args: sendArgs,
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.andThen(requireServer, send(args))),
});

export const sendCallInternal = internalMutation({
  args: sendArgs,
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, send(args)),
});

export const readCall = query({
  args: readArgs,
  returns: readValidator,
  handler: (ctx, args) => runQueryHandler(ctx, Effect.andThen(requireServer, read(args))),
});

export const readCallInternal = internalQuery({
  args: readArgs,
  returns: readValidator,
  handler: (ctx, args) => runQueryHandler(ctx, read(args)),
});

export const cancelCall = mutation({
  args: cancelArgs,
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.andThen(requireServer, cancel(args))),
});

export const cancelCallInternal = internalMutation({
  args: cancelArgs,
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, cancel(args)),
});

export const waitForDevice = mutation({
  args: { sandboxId: v.string(), runId: v.string(), url: v.string() },
  returns: v.boolean(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    yield* requireServer;
    const device = (yield* deviceForSandbox(args.sandboxId))?.device;
    if (!device || device.online) return false;
    const earlier = yield* waitOf(args.runId);
    const wait = {
      deviceId: device.deviceId,
      runId: args.runId,
      url: args.url,
      expiresAt: (yield* Clock.currentTimeMillis) + DOCK_OFFLINE_WAIT_MS,
    };
    if (earlier) yield* dbWrite((db) => db.replace(earlier._id, wait));
    else yield* dbWrite((db) => db.insert("deviceWaits", wait));
    return true;
  })),
});

export const wakeRunInternal = internalAction({
  args: { runId: v.string(), url: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const { ok, status } = await fetch(args.url, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
    if (!ok && (status >= 500 || status === 429)) throw new Error(`Trigger.dev answered ${status} when a device came online.`);
    await ctx.runMutation(internal.dock.endWaitInternal, args);
    return null;
  },
});

export const endWaitInternal = internalMutation({
  args: { runId: v.string(), url: v.string() },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const wait = yield* waitOf(args.runId);
    if (wait?.url === args.url) yield* dbWrite((db) => db.delete(wait._id));
    return null;
  })),
});

export const retryWakesInternal = internalMutation({
  args: {},
  returns: v.null(),
  handler: (ctx) => runMutationHandler(ctx, Effect.gen(function* () {
    for (let last = ""; ;) {
      const wait = yield* dbRead((db) => db.query("deviceWaits").withIndex("by_device_id", (q) => q.gt("deviceId", last)).first());
      if (!wait) return null;
      last = wait.deviceId;
      const device = yield* findDevice(last);
      if (!device || device.online || device.revokedAt) yield* wakeWaitingRuns(last);
    }
  })),
});

const purgeCost = (row: Doc<"deviceCalls"> | Doc<"deviceCallChunks">) => Math.max(PURGE_ROW_BYTES, getDocumentSize(row));

const purgeCalls = Effect.fnUntraced(function* (now: number) {
  let budget = PURGE_BYTES;
  while (budget > 0) {
    const call = yield* dbRead((db) => db.query("deviceCalls").withIndex("by_expires", (q) => q.lt("expiresAt", now)).first());
    if (!call) return false;
    budget -= purgeCost(call);
    for (let full = true; full;) {
      if (budget <= 0) return true;
      const chunks = yield* dbRead((db) => db.query("deviceCallChunks").withIndex("by_call", (q) => q.eq("callId", call.callId)).take(PURGE_CHUNKS));
      for (const chunk of chunks) {
        yield* dbWrite((db) => db.delete(chunk._id));
        budget -= purgeCost(chunk);
      }
      full = chunks.length === PURGE_CHUNKS;
    }
    yield* dbWrite((db) => db.delete(call._id));
  }
  return true;
});

export const purgeInternal = internalMutation({
  args: {},
  returns: v.null(),
  handler: (ctx) => runMutationHandler(ctx, Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    let more = yield* purgeCalls(now);
    for (const table of ["devicePairings", "deviceWaits"] as const) {
      const expired = yield* dbRead((db) => db.query(table).withIndex("by_expires", (q) => q.lt("expiresAt", now)).take(PURGE_ROWS));
      for (const row of expired) yield* dbWrite((db) => db.delete(row._id));
      more ||= expired.length === PURGE_ROWS;
    }
    if (more) yield* withMutationCtx((ctx): Promise<unknown> => ctx.scheduler.runAfter(0, internal.dock.purgeInternal, {}));
    return null;
  })),
});
