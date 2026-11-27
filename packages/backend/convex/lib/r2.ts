import { R2 } from "@convex-dev/r2";
import { Context, Effect, Layer, Option, Schema } from "effect";

import { components } from "../_generated/api";
import type { ActionCtx } from "../_generated/server";
import { ActionContext } from "./action";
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

export async function deleteR2Objects(ctx: Parameters<typeof r2.deleteObject>[0], keys: string[]) {
  const uniqueKeys = Array.from(new Set(keys.filter(Boolean)));
  await Promise.all(uniqueKeys.map((key) => r2.deleteObject(ctx, key)));
}

const UploadedFilePart = Schema.Struct({
  type: Schema.Literal("file"),
  providerMetadata: Schema.Struct({ autopr: Schema.Struct({ r2Key: Schema.String }) }),
});
const decodeUploadedFilePart = Schema.decodeUnknownOption(UploadedFilePart);

/** The R2 key clients attach to an uploaded image's file part, at `providerMetadata.autopr.r2Key`. */
export function uploadedImageKey(part: unknown) {
  return Option.getOrNull(Option.map(decodeUploadedFilePart(part), (file) => file.providerMetadata.autopr.r2Key));
}

/** An R2 call failed. `cause` is what the R2 component threw. */
export class R2Error extends Schema.TaggedError<R2Error>()("R2Error", {
  key: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/** A store found the key already written, as when a retry repeats an upload that landed. */
export class R2ObjectExists extends Schema.TaggedError<R2ObjectExists>()("R2ObjectExists", {
  key: Schema.String,
}) {}

/**
 * The R2 component reports an existing key only in its message; this is the
 * one place that reads it.
 */
function storeFailure(key: string, cause: unknown) {
  const message = errorMessage(cause);
  return message.includes("Metadata already exists") && message.includes(key)
    ? new R2ObjectExists({ key })
    : new R2Error({ key, message, cause });
}

const r2Call = <A>(key: string, evaluate: () => Promise<A>) =>
  Effect.tryPromise({ try: evaluate, catch: (cause) => new R2Error({ key, message: errorMessage(cause), cause }) });

/** Autopr's R2 bucket, for action code. Storing and deleting run in the current action. */
export class R2Storage extends Context.Service<R2Storage, {
  /** A signed URL that reads `key` for `expiresInSeconds`. */
  url(key: string, expiresInSeconds?: number): Effect.Effect<string, R2Error>;
  store(
    key: string,
    body: Blob | Uint8Array,
    options: { type: string; disposition: string; cacheControl: string },
  ): Effect.Effect<void, R2Error | R2ObjectExists, ActionContext>;
  delete(key: string): Effect.Effect<void, R2Error, ActionContext>;
}>()("@autopr/backend/R2Storage") {
  static readonly layer = Layer.succeed(R2Storage, R2Storage.of({
    url: (key, expiresInSeconds = SIGNED_URL_TTL_SECONDS) =>
      r2Call(key, () => r2.getUrl(key, { expiresIn: expiresInSeconds })),
    store: (key, body, options) =>
      ActionContext.use(({ ctx }) =>
        Effect.tryPromise({
          try: () => r2.store(r2ActionCtx(ctx), body, { key, ...options }),
          catch: (cause) => storeFailure(key, cause),
        })).pipe(Effect.asVoid),
    delete: (key) => ActionContext.use(({ ctx }) => r2Call(key, () => r2.deleteObject(r2ActionCtx(ctx), key))),
  }));
}
