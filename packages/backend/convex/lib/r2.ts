import { R2 } from "@convex-dev/r2";

import { components } from "../_generated/api";
import type { ActionCtx } from "../_generated/server";
import { errorMessage } from "./errors";

export const r2 = new R2(components.r2);

/** Lifetime of signed image and recording URLs handed to clients. */
export const SIGNED_URL_TTL_SECONDS = 60 * 60;

/** @convex-dev/r2 types its action ctx differently from our generated ActionCtx; the runtime object is the same. */
export function r2ActionCtx(ctx: ActionCtx) {
  return ctx as unknown as Parameters<typeof r2.store>[0];
}

export function safeObjectKeySegment(value: string) {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 160) || "unknown";
}

/** A retried store of the same key fails because the first attempt already wrote it. */
export function isExistingR2ObjectError(error: unknown, key: string) {
  const message = errorMessage(error);
  return message.includes("Metadata already exists") && message.includes(key);
}

export async function deleteR2Objects(ctx: Parameters<typeof r2.deleteObject>[0], keys: string[]) {
  const uniqueKeys = Array.from(new Set(keys.filter(Boolean)));
  await Promise.all(uniqueKeys.map((key) => r2.deleteObject(ctx, key)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The R2 key clients attach to an uploaded image's file part, at `providerMetadata.autopr.r2Key`. */
export function uploadedImageKey(part: unknown) {
  if (!isRecord(part) || part.type !== "file" || !isRecord(part.providerMetadata)) return null;
  const autoprMetadata = part.providerMetadata.autopr;
  return isRecord(autoprMetadata) && typeof autoprMetadata.r2Key === "string" ? autoprMetadata.r2Key : null;
}
