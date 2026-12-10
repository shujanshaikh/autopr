import {
  MAX_DEVICE_NAME_LENGTH,
  normalizePairingCode,
  PAIRING_CODE_ALPHABET,
  PAIRING_CODE_LENGTH,
  PAIRING_TTL_MS,
} from "@autopr/shared/dock";
import { type Infer, v } from "convex/values";
import { Clock, Effect } from "effect";

import type { Doc } from "./_generated/dataModel";
import { mutation, query } from "./_generated/server";
import { dockMachineValidator, findDeviceByToken, hashDeviceToken, requireOwnedDevice } from "./lib/device";
import { ClientError } from "./lib/errors";
import { currentUserId, dbRead, dbWrite, runMutationHandler, runQueryHandler } from "./lib/functions";
import { requireServer } from "./lib/serverIdentity";
import { disconnectDevice, wakeWaitingRuns } from "./dock";

const MAX_MACHINE_FIELD_LENGTH = 255;

const deviceValidator = v.object({
  deviceId: v.string(),
  name: v.string(),
  machine: dockMachineValidator,
  version: v.optional(v.string()),
  online: v.boolean(),
  lastConnectedAt: v.optional(v.number()),
  folders: v.array(v.string()),
  repositories: v.array(v.object({ fullName: v.string(), path: v.string() })),
  createdAt: v.number(),
});

export type Device = Infer<typeof deviceValidator>;

const deviceView = (device: Doc<"devices">): Device => ({
  deviceId: device.deviceId,
  name: device.name,
  machine: device.machine,
  version: device.version,
  online: device.online,
  lastConnectedAt: device.lastConnectedAt,
  folders: device.folders,
  repositories: device.repositories,
  createdAt: device.createdAt,
});

export const list = query({
  args: {},
  returns: v.array(deviceValidator),
  handler: (ctx) => runQueryHandler(ctx, Effect.gen(function* () {
    const authorId = yield* currentUserId;
    const devices = yield* dbRead((db) => db.query("devices").withIndex("by_author", (q) => q.eq("authorId", authorId)).collect());
    return devices
      .filter((device) => !device.revokedAt)
      .sort((left, right) => left.name.localeCompare(right.name))
      .map(deviceView);
  })),
});

const requireDeviceName = Effect.fnUntraced(function* (name: string) {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > MAX_DEVICE_NAME_LENGTH) {
    return yield* new ClientError({ code: "INVALID_DEVICE_NAME", message: `Use a device name of 1 to ${MAX_DEVICE_NAME_LENGTH} characters.` });
  }
  return trimmed;
});

export const rename = mutation({
  args: { deviceId: v.string(), name: v.string() },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const device = yield* requireOwnedDevice(args.deviceId, yield* currentUserId);
    const name = yield* requireDeviceName(args.name);
    yield* dbWrite((db) => db.patch(device._id, { name }));
    return null;
  })),
});

export const revoke = mutation({
  args: { deviceId: v.string() },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const device = yield* requireOwnedDevice(args.deviceId, yield* currentUserId);
    const now = yield* Clock.currentTimeMillis;
    yield* disconnectDevice(device, "This device was revoked.");
    yield* dbWrite((db) => db.patch(device._id, { revokedAt: now }));
    yield* wakeWaitingRuns(device.deviceId);
    return null;
  })),
});

const pairingByCode = Effect.fnUntraced(function* (input: string) {
  const code = normalizePairingCode(input);
  if (!code) return null;
  const pairing = yield* dbRead((db) => db.query("devicePairings").withIndex("by_code", (q) => q.eq("code", code)).unique());
  return pairing && pairing.expiresAt > (yield* Clock.currentTimeMillis) ? pairing : null;
});

const pairingByToken = Effect.fnUntraced(function* (token: string) {
  const tokenHash = yield* hashDeviceToken(token);
  return yield* dbRead((db) => db.query("devicePairings").withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash)).unique());
});

const newPairingCode = Effect.gen(function* () {
  for (;;) {
    const code = Array.from(
      crypto.getRandomValues(new Uint8Array(PAIRING_CODE_LENGTH)),
      (byte) => PAIRING_CODE_ALPHABET[byte % PAIRING_CODE_ALPHABET.length],
    ).join("");
    const taken = yield* dbRead((db) => db.query("devicePairings").withIndex("by_code", (q) => q.eq("code", code)).first());
    if (!taken) return code;
  }
});

export const startPairing = mutation({
  args: { token: v.string(), machine: dockMachineValidator },
  returns: v.object({ code: v.string(), expiresAt: v.number() }),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    if (args.token.length < 64) return yield* new ClientError({ code: "INVALID_DEVICE_TOKEN" });
    const previous = yield* pairingByToken(args.token);
    if (previous) yield* dbWrite((db) => db.delete(previous._id));
    const code = yield* newPairingCode;
    const expiresAt = (yield* Clock.currentTimeMillis) + PAIRING_TTL_MS;
    const tokenHash = yield* hashDeviceToken(args.token);
    yield* dbWrite((db) => db.insert("devicePairings", {
      code,
      tokenHash,
      machine: {
        hostname: args.machine.hostname.slice(0, MAX_MACHINE_FIELD_LENGTH),
        platform: args.machine.platform,
        arch: args.machine.arch.slice(0, MAX_MACHINE_FIELD_LENGTH),
      },
      expiresAt,
    }));
    return { code, expiresAt };
  })),
});

export const pairingStatus = query({
  args: { token: v.string() },
  returns: v.union(
    v.object({ status: v.literal("waiting") }),
    v.object({ status: v.literal("approved"), accountLabel: v.string(), name: v.string() }),
    v.object({ status: v.literal("expired") }),
  ),
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    const pairing = yield* pairingByToken(args.token);
    if (!pairing) return { status: "expired" as const };
    return pairing.approval
      ? { status: "approved" as const, accountLabel: pairing.approval.accountLabel, name: pairing.approval.name }
      : { status: "waiting" as const };
  })),
});

export const findPairing = query({
  args: { code: v.string() },
  returns: v.union(v.null(), v.object({ machine: dockMachineValidator, approved: v.boolean() })),
  handler: (ctx, args) => runQueryHandler(ctx, Effect.gen(function* () {
    yield* currentUserId;
    const pairing = yield* pairingByCode(args.code);
    return pairing ? { machine: pairing.machine, approved: Boolean(pairing.approval) } : null;
  })),
});

export const approvePairing = mutation({
  args: { authorId: v.string(), accountLabel: v.string(), code: v.string(), name: v.string() },
  returns: v.null(),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    yield* requireServer;
    const name = yield* requireDeviceName(args.name);
    const pairing = yield* pairingByCode(args.code);
    if (!pairing || pairing.approval) {
      return yield* new ClientError({ code: "PAIRING_CODE_INVALID", message: "This pairing code expired or was already used. Run \"autopr dock\" again for a new one." });
    }
    yield* dbWrite((db) => db.patch(pairing._id, { approval: { authorId: args.authorId, accountLabel: args.accountLabel, name } }));
    return null;
  })),
});

export const finishPairing = mutation({
  args: { token: v.string(), accept: v.boolean() },
  returns: v.union(v.null(), v.object({ deviceId: v.string() })),
  handler: (ctx, args) => runMutationHandler(ctx, Effect.gen(function* () {
    const pairing = yield* pairingByToken(args.token);
    if (!pairing) {
      const paired = args.accept ? yield* findDeviceByToken(args.token) : null;
      return paired ? { deviceId: paired.deviceId } : null;
    }
    const now = yield* Clock.currentTimeMillis;
    yield* dbWrite((db) => db.delete(pairing._id));
    if (!args.accept || !pairing.approval || pairing.expiresAt <= now) return null;
    const deviceId = crypto.randomUUID();
    const { approval, tokenHash, machine } = pairing;
    yield* dbWrite((db) => db.insert("devices", {
      deviceId,
      ...approval,
      tokenHash,
      machine,
      online: false,
      folders: [],
      repositories: [],
      createdAt: now,
    }));
    return { deviceId };
  })),
});

