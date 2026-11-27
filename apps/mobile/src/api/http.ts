import { isRetryableStatus } from "@autopr/shared/retryable-status";
import { responseErrorMessage } from "@autopr/shared/web-api";
import { Context, Duration, Effect, Option, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { mobileConfig } from "../config";

/** The web app origin every request is sent to. Defaults to `EXPO_PUBLIC_WEB_URL`, inlined at build time. */
export const WebUrl = Context.Reference<string>("@autopr/mobile/api/WebUrl", {
  defaultValue: () => mobileConfig.webUrl,
});

/** How long a JSON request may take, headers and body included, unless the caller says otherwise. */
export const DEFAULT_REQUEST_TIMEOUT = Duration.seconds(30);

// Errors

/** The web app answered with a non-2xx status; `message` is the body's error message when it has one. */
export class ErrorResponse extends Schema.TaggedError<ErrorResponse>()("ErrorResponse", {
  status: Schema.Int,
  message: Schema.String,
  /** The body's machine-readable `code`, e.g. `GITHUB_NOT_CONNECTED`. */
  code: Schema.optional(Schema.String),
}) {}

const decodeErrorCode = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String }));

export class Timeout extends Schema.TaggedError<Timeout>()("Timeout", {}) {
  override get message() {
    return "The request timed out. Try again.";
  }
}

/** The request never got an HTTP response. */
export class TransportError extends Schema.TaggedError<TransportError>()("TransportError", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return "Could not reach the server. Check your connection.";
  }
}

/** A 2xx body that does not hold what the route promises. */
export class InvalidResponse extends Schema.TaggedError<InvalidResponse>()("InvalidResponse", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return "The server sent an unexpected response.";
  }
}

/** No session to authenticate the request with. */
export class SignedOut extends Schema.TaggedError<SignedOut>()("SignedOut", {}) {
  override get message() {
    return "Sign in to continue.";
  }
}

/** Every failed web app request. Recover per case with `Effect.catchReason(s)("WebApiError", ...)`. */
export class WebApiError extends Schema.TaggedError<WebApiError>()("WebApiError", {
  reason: Schema.Union([ErrorResponse, Timeout, TransportError, InvalidResponse, SignedOut]),
}) {
  override get message() {
    return this.reason.message;
  }

  /** Whether trying again later may succeed: a transient status, a timeout, or a dropped connection. */
  get retryable() {
    switch (this.reason._tag) {
      case "Timeout":
      case "TransportError":
        return true;
      case "ErrorResponse":
        return isRetryableStatus(this.reason.status);
      default:
        return false;
    }
  }
}

const fail = (reason: WebApiError["reason"]) => Effect.fail(new WebApiError({ reason }));

// Requests

/** The platform `HttpClient` pointed at `WebUrl`. Transport failures become `WebApiError`. */
export const makeWebClient = Effect.gen(function* () {
  const baseUrl = yield* WebUrl;
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl(baseUrl)));
  return (request: HttpClientRequest.HttpClientRequest) =>
    client.execute(request).pipe(Effect.catchTag("HttpClientError", (cause) => fail(new TransportError({ cause }))));
});

export interface JsonRequestOptions {
  /** Defaults to `DEFAULT_REQUEST_TIMEOUT`; `null` waits for as long as the server holds the request open. */
  readonly timeout?: Duration.Input | null;
}

/** A JSON request to `path`: `body` is sent as JSON when given. */
export const jsonRequest = (method: "GET" | "POST", path: string, body?: unknown) => {
  const request = HttpClientRequest.make(method)(path).pipe(HttpClientRequest.acceptJson);
  return body === undefined ? request : HttpClientRequest.bodyJsonUnsafe(request, body);
};

/** Reads a non-2xx response's error body into a `WebApiError`. */
export const errorResponse = (response: HttpClientResponse.HttpClientResponse) =>
  response.json.pipe(
    Effect.orElseSucceed(() => null),
    Effect.flatMap((body) =>
      fail(new ErrorResponse({
        status: response.status,
        message: responseErrorMessage(body) ?? `Request failed (${response.status}).`,
        code: Option.getOrUndefined(Option.map(decodeErrorCode(body), ({ code }) => code)),
      })),
    ),
  );

/** Decodes a 2xx JSON body with `schema`; any other status fails with the body's error message. */
export const decodeJson = <S extends Schema.Constraint>(schema: S) => {
  const decode = HttpClientResponse.schemaBodyJson(schema);
  return (response: HttpClientResponse.HttpClientResponse) =>
    response.status >= 200 && response.status < 300
      ? decode(response).pipe(Effect.mapError((cause) => new WebApiError({ reason: new InvalidResponse({ cause }) })))
      : errorResponse(response);
};

/** Bounds a request, headers and body included, by `timeout`; interrupting it aborts the fetch. */
export const withTimeout = (timeout: Duration.Input | null | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | WebApiError, R> =>
    timeout === null
      ? effect
      : Effect.timeoutOrElse(effect, {
          duration: timeout ?? DEFAULT_REQUEST_TIMEOUT,
          orElse: () => fail(new Timeout()),
        });
