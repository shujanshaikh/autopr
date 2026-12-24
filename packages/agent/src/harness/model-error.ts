import { APICallError } from "ai";
import { Context, Duration, Effect, Predicate, Schedule, Schema } from "effect";

const MAX_RETRIES = 5;
export const MAX_RETRY_DELAY = Duration.minutes(1);
const MAX_CAUSE_DEPTH = 5;

const THROTTLED = /rate.?limit|too many (?:requests|tokens)|throttl/i;
const OVERFLOW = /prompt is too long|request_too_large|context_length_exceeded|model_context_window_exceeded|maximum context length|exceeds? the (?:model's )?(?:maximum )?context (?:window|length|limit)|exceed context limit|input is too long|input token count.{0,40}exceeds the maximum number of tokens/i;
const EXHAUSTED = /insufficient_quota|exceeded your current quota|credit balance/i;
const PER_MINUTE_QUOTA = /PerMinute/;
const PER_DAY_QUOTA = /PerDay/;
const BILLING = /billing|payment|spend(?:ing)? limit|usage limit/i;
const UNAVAILABLE = /overloaded|service.?unavailable|server.?error|internal.?error|bad gateway|temporar|timed? ?out|timeout|network|socket|connection|connect error|fetch failed|terminated|econn|epipe|enotfound|eai_again|und_err|upstream|stream (?:ended|closed)|ended without|no output generated|premature close|try again/i;
const UNAVAILABLE_STATUS: ReadonlySet<number> = new Set([408, 409, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 529]);

export class ModelUnavailable extends Schema.TaggedError<ModelUnavailable>()("ModelUnavailable", {
  message: Schema.String,
  retryAfter: Schema.optional(Schema.Duration),
  cause: Schema.optional(Schema.Defect()),
}) {}

export class ContextOverflow extends Schema.TaggedError<ContextOverflow>()("ContextOverflow", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class ModelRejected extends Schema.TaggedError<ModelRejected>()("ModelRejected", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export class ModelError extends Schema.TaggedError<ModelError>()("ModelError", {
  reason: Schema.Union([ModelUnavailable, ContextOverflow, ModelRejected]),
}) {
  override get message() {
    return this.reason.message;
  }
}

function errorText(error: unknown, depth = 0): string {
  if (Predicate.isString(error)) return error;
  if (!Predicate.isObject(error) || depth > MAX_CAUSE_DEPTH) return "";
  const own = [error.name, error.message, error.code, error.type].filter(Predicate.isString);
  const nested = [error.error, error.response, error.data, error.responseBody, error.cause].map((value) => errorText(value, depth + 1));
  return [...own, ...nested].filter(Boolean).join("\n");
}

function retryAfter(error: unknown, text: string, now: number) {
  const headers = APICallError.isInstance(error) ? error.responseHeaders : undefined;
  const after = headers?.["retry-after"];
  const millis = [
    Number(headers?.["retry-after-ms"]),
    Number(after) * 1_000,
    Date.parse(after ?? "") - now,
    Number(/"retryDelay":\s*"([\d.]+)s"/.exec(text)?.[1]) * 1_000,
  ].find((delay) => delay > 0);
  return millis === undefined ? undefined : Duration.millis(millis);
}

export function modelError(cause: unknown, now = 0): ModelError {
  if (cause instanceof ModelError) return cause;
  const text = errorText(cause);
  const message = cause instanceof Error ? cause.message : text || String(cause);
  const status = APICallError.isInstance(cause) ? cause.statusCode : undefined;
  const refillsSoon = PER_MINUTE_QUOTA.test(text) && !PER_DAY_QUOTA.test(text);
  const throttled = refillsSoon || THROTTLED.test(text);
  if ((EXHAUSTED.test(text) && !refillsSoon) || (BILLING.test(text) && !throttled)) return new ModelError({ reason: new ModelRejected({ message, cause }) });
  if (status === 413 || (OVERFLOW.test(text) && !throttled)) return new ModelError({ reason: new ContextOverflow({ message, cause }) });
  const unavailable = status === undefined ? throttled || UNAVAILABLE.test(text) : UNAVAILABLE_STATUS.has(status);
  return new ModelError({
    reason: unavailable
      ? new ModelUnavailable({ message, cause, retryAfter: retryAfter(cause, text, now) })
      : new ModelRejected({ message, cause }),
  });
}

export const FirstRetryDelay = Context.Reference<Duration.Duration>("@autopr/agent/harness/FirstRetryDelay", {
  defaultValue: () => Duration.seconds(2),
});

export const RetryUntil = Context.Reference<number | undefined>("@autopr/agent/harness/RetryUntil", {
  defaultValue: () => undefined,
});

const modelRetries = (first: Duration.Duration) =>
  Schedule.min([Schedule.exponential(first), Schedule.spaced(MAX_RETRY_DELAY)]).pipe(
    Schedule.upTo({ times: MAX_RETRIES }),
    Schedule.setInputType<ModelError>(),
    Schedule.modifyDelay(({ input, duration }) => {
      const asked = input.reason._tag === "ModelUnavailable" ? input.reason.retryAfter : undefined;
      return Effect.succeed(asked ? Duration.min(MAX_RETRY_DELAY, Duration.max(duration, asked)) : duration);
    }),
    Schedule.while(({ input, now, duration }) => Effect.map(RetryUntil, (until) =>
      input.reason._tag === "ModelUnavailable" && (until === undefined || now + Duration.toMillis(duration) < until))),
  );

export const retryModel = <A, R>(request: Effect.Effect<A, ModelError, R>): Effect.Effect<A, ModelError, R> =>
  Effect.flatMap(FirstRetryDelay, (first) => Effect.retry(request, modelRetries(first)));
