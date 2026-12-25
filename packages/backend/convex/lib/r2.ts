import { GetObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { R2 } from "@convex-dev/r2";
import { Clock, Context, Effect, Layer, Option, Schema } from "effect";

import { components } from "../_generated/api";
import type { ActionCtx } from "../_generated/server";
import { ActionContext } from "./action";
import { errorMessage } from "./errors";
import { convexPromise, withMutationCtx } from "./functions";

export const r2 = new R2(components.r2);

export const SIGNED_URL_TTL_SECONDS = 60 * 60;
const CACHEABLE_URL_WINDOW_SECONDS = 30 * 60;
const BROWSER_CACHE_SECONDS = 24 * 60 * 60;

const signR2Url = getSignedUrl as unknown as (
  client: typeof r2.client,
  command: GetObjectCommand,
  options: { signingDate: Date; expiresIn: number },
) => Promise<string>;

export function r2ActionCtx(ctx: ActionCtx) {
  return ctx as unknown as Parameters<typeof r2.store>[0];
}

export function safeObjectKeySegment(value: string) {
  return value.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 160) || "unknown";
}

export const signedR2Url = (key: string, expiresInSeconds: number) =>
  convexPromise(() => r2.getUrl(key, { expiresIn: expiresInSeconds }));

export const cacheableR2Url = Effect.fnUntraced(function* (key: string) {
  const now = yield* Clock.currentTimeMillis;
  const windowStart = new Date(now - now % (CACHEABLE_URL_WINDOW_SECONDS * 1000));
  const command = new GetObjectCommand({
    Bucket: r2.config.bucket,
    Key: key,
    ResponseCacheControl: `private, max-age=${BROWSER_CACHE_SECONDS}`,
  });
  return yield* convexPromise(() => signR2Url(r2.client, command, {
    signingDate: windowStart,
    expiresIn: CACHEABLE_URL_WINDOW_SECONDS + SIGNED_URL_TTL_SECONDS,
  }));
});

export const deleteR2Objects = (keys: ReadonlyArray<string>) =>
  Effect.forEach(
    new Set(keys.filter(Boolean)),
    (key) => withMutationCtx((ctx) => r2.deleteObject(ctx, key)),
    { concurrency: "unbounded", discard: true },
  );

const UploadedFilePart = Schema.Struct({
  type: Schema.Literal("file"),
  providerMetadata: Schema.Struct({ autopr: Schema.Struct({ r2Key: Schema.String }) }),
});
const decodeUploadedFilePart = Schema.decodeUnknownOption(UploadedFilePart);

export function uploadedImageKey(part: unknown) {
  return Option.getOrNull(Option.map(decodeUploadedFilePart(part), (file) => file.providerMetadata.autopr.r2Key));
}

export class R2Error extends Schema.TaggedError<R2Error>()("R2Error", {
  key: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

export class R2ObjectExists extends Schema.TaggedError<R2ObjectExists>()("R2ObjectExists", {
  key: Schema.String,
}) {}

function storeFailure(key: string, cause: unknown) {
  const message = errorMessage(cause);
  return message.includes("Metadata already exists") && message.includes(key)
    ? new R2ObjectExists({ key })
    : new R2Error({ key, message, cause });
}

const r2Call = <A>(key: string, evaluate: () => Promise<A>) =>
  Effect.tryPromise({ try: evaluate, catch: (cause) => new R2Error({ key, message: errorMessage(cause), cause }) });

export class R2Storage extends Context.Service<R2Storage, {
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
