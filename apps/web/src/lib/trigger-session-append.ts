import { Duration, Effect, Schema } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest, type HttpClientResponse } from "effect/http";

const MAX_APPEND_ATTEMPTS = 4;
const BASE_RETRY_DELAY_MS = 200;
const MAX_RETRY_DELAY_MS = 1_000;
const DEFAULT_APPEND_ATTEMPT_TIMEOUT = Duration.seconds(15);

/** The append was refused before sending, or its last attempt failed without an answer. */
export class TriggerSessionAppendError extends Schema.TaggedError<TriggerSessionAppendError>()("TriggerSessionAppendError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/** The backoff after failed attempt `attempt` (from 0): 200ms, doubling up to 1s. */
export function triggerSessionAppendRetryDelay(attempt: number) {
  return Duration.millis(Math.min(BASE_RETRY_DELAY_MS * 2 ** Math.max(0, attempt), MAX_RETRY_DELAY_MS));
}

function trustedHttpsUrl(raw: string, expectedOrigin?: string) {
  if (!URL.canParse(raw)) return Effect.fail(new TriggerSessionAppendError({ message: "Trigger.dev session append URL is invalid." }));
  const url = new URL(raw);
  if (url.protocol !== "https:") {
    return Effect.fail(new TriggerSessionAppendError({ message: "Trigger.dev session appends require HTTPS." }));
  }
  if (expectedOrigin && url.origin !== new URL(expectedOrigin).origin) {
    return Effect.fail(new TriggerSessionAppendError({ message: "Trigger.dev session append URL does not match the configured origin." }));
  }
  return Effect.succeed(url);
}

/** Interrupts once `signal` aborts. */
const interruptOnAbort = (signal: AbortSignal) =>
  Effect.callback<never>((resume) => {
    const onAbort = () => resume(Effect.interrupt);
    if (signal.aborted) return onAbort();
    signal.addEventListener("abort", onAbort, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", onAbort));
  });

/**
 * Appends one chunk to a Trigger.dev session input. Trigger.dev documents
 * session-input 500s as transient and append retries as idempotent when
 * `X-Part-Id` is reused, so a failed, timed-out or 500 attempt is retried with
 * one part id, up to four attempts. The last attempt's answer is returned
 * whatever its status. Interrupt, or abort `signal`, to stop.
 */
export const appendToTriggerSession = Effect.fn("appendToTriggerSession")(function* (options: {
  url: string;
  body: string;
  headers: Headers;
  trustedOrigin?: string;
  attemptTimeout?: Duration.Input;
  /** The browser request this append proxies; its disconnect stops the append and its retries. */
  signal?: AbortSignal;
}) {
  const client = yield* HttpClient.HttpClient;
  const url = yield* trustedHttpsUrl(options.url, options.trustedOrigin);
  if (options.signal?.aborted) return yield* Effect.interrupt;
  const headers = new Headers(options.headers);
  if (!headers.has("X-Part-Id")) headers.set("X-Part-Id", crypto.randomUUID());
  const request = HttpClientRequest.post(url).pipe(
    HttpClientRequest.setHeaders(Object.fromEntries(headers)),
    HttpClientRequest.bodyText(options.body, headers.get("content-type") ?? undefined),
  );
  const timeout = options.attemptTimeout ?? DEFAULT_APPEND_ATTEMPT_TIMEOUT;

  const send = (attempt: number): Effect.Effect<HttpClientResponse.HttpClientResponse, TriggerSessionAppendError> => {
    const last = attempt === MAX_APPEND_ATTEMPTS - 1;
    const retry = Effect.flatMap(Effect.sleep(triggerSessionAppendRetryDelay(attempt)), () => send(attempt + 1));
    return client.execute(request).pipe(
      Effect.timeout(timeout),
      Effect.matchEffect({
        onFailure: (cause) => last
          ? Effect.fail(new TriggerSessionAppendError({ message: "Trigger.dev session append failed.", cause }))
          : retry,
        onSuccess: (response) => response.status === 500 && !last ? retry : Effect.succeed(response),
      }),
    );
  };

  // Credentials must never follow a redirect off the trusted origin.
  const appended = send(0).pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }));
  return yield* (options.signal ? Effect.raceFirst(appended, interruptOnAbort(options.signal)) : appended);
});

/** A Trigger.dev answer as the web response the browser transport reads. */
export const toWebResponse = Effect.fnUntraced(function* (response: HttpClientResponse.HttpClientResponse) {
  const body = yield* response.text;
  const headers = new Headers();
  const contentType = response.headers["content-type"];
  if (contentType) headers.set("content-type", contentType);
  return new Response(response.status === 204 || response.status === 304 ? null : body, { status: response.status, headers });
});
