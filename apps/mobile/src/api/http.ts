import { isRetryableStatus } from "@autopr/shared/retryable-status";
import { responseErrorMessage } from "@autopr/shared/web-api";
import { Context, Duration, Effect, Option, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { mobileConfig } from "../config";

export const WebUrl = Context.Reference<string>("@autopr/mobile/api/WebUrl", {
  defaultValue: () => mobileConfig.webUrl,
});

export const DEFAULT_REQUEST_TIMEOUT = Duration.seconds(30);

export class ErrorResponse extends Schema.TaggedError<ErrorResponse>()("ErrorResponse", {
  status: Schema.Int,
  message: Schema.String,
  code: Schema.optional(Schema.String),
}) {}

const decodeErrorCode = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.String }));

export class Timeout extends Schema.TaggedError<Timeout>()("Timeout", {}) {
  override get message() {
    return "The request timed out. Try again.";
  }
}

export class TransportError extends Schema.TaggedError<TransportError>()("TransportError", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return "Could not reach the server. Check your connection.";
  }
}

export class InvalidResponse extends Schema.TaggedError<InvalidResponse>()("InvalidResponse", {
  cause: Schema.Defect(),
}) {
  override get message() {
    return "The server sent an unexpected response.";
  }
}

export class SignedOut extends Schema.TaggedError<SignedOut>()("SignedOut", {}) {
  override get message() {
    return "Sign in to continue.";
  }
}

export class WebApiError extends Schema.TaggedError<WebApiError>()("WebApiError", {
  reason: Schema.Union([ErrorResponse, Timeout, TransportError, InvalidResponse, SignedOut]),
}) {
  override get message() {
    return this.reason.message;
  }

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

export const makeWebClient = Effect.gen(function* () {
  const baseUrl = yield* WebUrl;
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.mapRequest(HttpClientRequest.prependUrl(baseUrl)));
  return (request: HttpClientRequest.HttpClientRequest) =>
    client.execute(request).pipe(Effect.catchTag("HttpClientError", (cause) => fail(new TransportError({ cause }))));
});

export interface JsonRequestOptions {
  readonly timeout?: Duration.Input | null;
}

export const jsonRequest = (method: "GET" | "POST", path: string, body?: unknown) => {
  const request = HttpClientRequest.make(method)(path).pipe(HttpClientRequest.acceptJson);
  return body === undefined ? request : HttpClientRequest.bodyJsonUnsafe(request, body);
};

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

export const decodeJson = <S extends Schema.Constraint>(schema: S) => {
  const decode = HttpClientResponse.schemaBodyJson(schema);
  return (response: HttpClientResponse.HttpClientResponse) =>
    response.status >= 200 && response.status < 300
      ? decode(response).pipe(Effect.mapError((cause) => new WebApiError({ reason: new InvalidResponse({ cause }) })))
      : errorResponse(response);
};

export const withTimeout = (timeout: Duration.Input | null | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E | WebApiError, R> =>
    timeout === null
      ? effect
      : Effect.timeoutOrElse(effect, {
          duration: timeout ?? DEFAULT_REQUEST_TIMEOUT,
          orElse: () => fail(new Timeout()),
        });
