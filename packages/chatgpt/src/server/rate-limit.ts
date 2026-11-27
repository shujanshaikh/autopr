import { Clock, Config, Context, Duration, Effect, Layer, Option, Schema } from "effect";
import type { ChatGPTStoreError } from "../core/errors.ts";
import type { Store } from "../core/store.ts";

export const RateLimitBucket = Schema.Struct({ count: Schema.Number, resetAt: Schema.Number });
export type RateLimitBucket = typeof RateLimitBucket.Type;

const DEFAULT_LIMIT = 30;
const WINDOW = Duration.minutes(1);

export class RateLimiter extends Context.Service<
  RateLimiter,
  {
    readonly consume: (key: string) => Effect.Effect<Option.Option<number>, ChatGPTStoreError>;
  }
>()("@autopr/chatgpt/server/rate-limit/RateLimiter") {
  static readonly layerDisabled: Layer.Layer<RateLimiter> = Layer.succeed(
    RateLimiter,
    RateLimiter.of({ consume: () => Effect.succeedNone }),
  );

  static readonly layerFixedWindow = (options: {
    readonly limit?: number | undefined;
    readonly store: Store<RateLimitBucket>;
  }): Layer.Layer<RateLimiter> => {
    const limit = options.limit ?? DEFAULT_LIMIT;
    const windowMs = Duration.toMillis(WINDOW);
    return Layer.succeed(
      RateLimiter,
      RateLimiter.of({
        consume: Effect.fn("RateLimiter.consume")(function* (key: string) {
          const now = yield* Clock.currentTimeMillis;
          const bucket = yield* options.store.update(key, (current) => {
            const next = Option.match(Option.filter(current, (bucket) => bucket.resetAt > now), {
              onNone: () => ({ count: 1, resetAt: now + windowMs }),
              onSome: (bucket) => ({ ...bucket, count: bucket.count + 1 }),
            });
            return { value: next, ttl: Math.max(1, next.resetAt - now) };
          });
          return bucket.count > limit
            ? Option.some(Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)))
            : Option.none();
        }),
      }),
    );
  };

  static readonly layerConfig = (store: Store<RateLimitBucket>): Layer.Layer<RateLimiter, Config.ConfigError> =>
    Layer.unwrap(
      Effect.map(Config.option(Config.Int("LWC_RATE_LIMIT_PER_MINUTE")), (limit) =>
        RateLimiter.layerFixedWindow({ limit: Option.getOrUndefined(Option.filter(limit, (n) => n > 0)), store }),
      ),
    );
}
