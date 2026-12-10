import { DOCK_ERROR_CODES, DOCK_PLATFORMS, parseDockSandboxId } from "@autopr/shared/dock";
import { v } from "convex/values";
import { Effect } from "effect";

import type { Doc } from "../_generated/dataModel";
import { hashAgentPersistenceToken } from "./agentPersistence";
import { findOwnedThread } from "./auth";
import { ClientError } from "./errors";
import { dbRead } from "./functions";

export const dockMachineValidator = v.object({
  hostname: v.string(),
  platform: v.union(...DOCK_PLATFORMS.map((platform) => v.literal(platform))),
  arch: v.string(),
});

export const dockRepositoryValidator = v.object({ fullName: v.string(), path: v.string() });

export const dockStreamValidator = v.union(v.literal("stdout"), v.literal("stderr"));

export const deviceCallStatusValidator = v.union(v.literal("open"), v.literal("running"), v.literal("done"));

export const dockErrorValidator = v.object({
  code: v.union(...DOCK_ERROR_CODES.map((code) => v.literal(code))),
  message: v.string(),
});

export const hashDeviceToken = hashAgentPersistenceToken;

export const findDevice = (deviceId: string) =>
  dbRead((db) => db.query("devices").withIndex("by_device_id", (q) => q.eq("deviceId", deviceId)).unique());

export const findDeviceByToken = Effect.fnUntraced(function* (token: string) {
  const tokenHash = yield* hashDeviceToken(token);
  const device = yield* dbRead((db) => db.query("devices").withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash)).unique());
  return device && !device.revokedAt ? device : null;
});

export const requireOwnedDevice = Effect.fnUntraced(function* (deviceId: string, authorId: string) {
  const device = yield* findDevice(deviceId);
  if (!device || device.authorId !== authorId || device.revokedAt) {
    return yield* new ClientError({ code: "DEVICE_NOT_FOUND", message: "This device is not paired with your account." });
  }
  return device;
});

export const deviceForSandbox = Effect.fnUntraced(function* (sandboxId: string) {
  const target = parseDockSandboxId(sandboxId);
  const device = target ? yield* findDevice(target.deviceId) : null;
  if (!target || !device || device.revokedAt) return null;
  const thread = yield* findOwnedThread(target.threadId, device.authorId);
  return thread?.deviceId === device.deviceId ? { device, thread } : null;
});

export function deviceThreadHome(device: Pick<Doc<"devices">, "worktreesDir">, threadId: string) {
  return `${device.worktreesDir}/${threadId}`;
}

export function deviceOffline(device: Pick<Doc<"devices">, "name">) {
  return new ClientError({
    code: "DEVICE_OFFLINE",
    message: `${device.name} is offline. Run "autopr dock" on it, then try again.`,
  });
}
